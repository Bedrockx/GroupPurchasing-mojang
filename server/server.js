/*
 * 服务端代码说明
 * 此服务端代码仅用于编辑，不在本地环境运行
 * 请勿尝试在本地安装依赖或执行运行操作，以免生成不必要的文件
 */

// ==================== 1. 模块导入 ====================
const express = require('express');
const http = require('http');
const socketIO = require('socket.io');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const gzipLog = require('util').promisify(require('zlib').gzip);
const gunzipLog = require('util').promisify(require('zlib').gunzip);

// ==================== 2. 常量定义 ====================
// 服务端版本号
const SERVER_VERSION = '1.5.4';

// 错误类型枚举
const ErrorType = {
  VALIDATION: 'VALIDATION',
  AUTHENTICATION: 'AUTHENTICATION',
  AUTHORIZATION: 'AUTHORIZATION',
  NOT_FOUND: 'NOT_FOUND',
  INTERNAL: 'INTERNAL',
  NETWORK: 'NETWORK',
  DATA: 'DATA'
};

// 日志分类常量
const LOG_TYPES = {
  INFO: 'info',
  ERROR: 'error',
  WARN: 'warn',
  DEBUG: 'debug',
  RIDE: 'ride',
  ONLINE: 'online',
  ADMIN: 'admin',
  LOGIN: 'login',
  POINTS: 'points',
  FILE: 'file',
  CLEANUP: 'cleanup',
  TIMER: 'timer',
  SOCKET: 'socket',
  VERSION: 'version'
};

// 连接限制
const MAX_CONNECTIONS = 250;
const DATA_CHANGE_DELAY = 1000;
const LOGIN_KEY_TTL = 120 * 1000;
const LOGIN_MAX_ATTEMPTS = 3;

// 流量调度配置：上行和下行各 3Mbps，应用层按 330KiB/s 控制并预留协议开销。
const TRAFFIC_RATE_BYTES_PER_SECOND = 330 * 1024;
const TRAFFIC_BURST_BYTES = 330 * 1024;
const TRAFFIC_CHUNK_BYTES = 128 * 1024;
const TRAFFIC_MAX_QUEUE_BYTES = 16 * 1024 * 1024;
const TRAFFIC_TRANSFER_TIMEOUT = 2 * 60 * 1000;
const TRAFFIC_PRIORITY = {
  PACKAGE: 10,
  TEXT: 20,
  IMAGE: 20
};
const REMOTE_CHUNK_BYTES = 96 * 1024;
const REMOTE_MAX_TRANSFER_BYTES = 32 * 1024 * 1024;
const REMOTE_MAX_CHUNKS = 2000;
const REMOTE_MAX_PENDING_COMMANDS = 16;

// 令牌桶类 - 用于全局带宽限制
class TokenBucket {
  constructor(capacity, fillRate) {
    this.capacity = capacity; // 桶容量（字节）
    this.fillRate = fillRate; // 填充速率（字节/秒）
    this.tokens = capacity; // 当前令牌数
    this.lastFillTime = Date.now(); // 上次填充时间
  }

  // 尝试获取令牌
  consume(amount) {
    this.refill();
    if (this.tokens >= amount) {
      this.tokens -= amount;
      return true;
    }
    return false;
  }

  // 填充令牌
  refill() {
    const now = Date.now();
    const elapsed = (now - this.lastFillTime) / 1000; // 秒
    const newTokens = elapsed * this.fillRate;
    this.tokens = Math.min(this.capacity, this.tokens + newTokens);
    this.lastFillTime = now;
  }
}

/**
 * 统一流量调度器。每个任务按优先级排队，同优先级任务使用轮询，避免单个传输独占带宽。
 */
class TrafficScheduler {
  constructor(name, rateBytesPerSecond = TRAFFIC_RATE_BYTES_PER_SECOND, burstBytes = TRAFFIC_BURST_BYTES) {
    this.name = name;
    this.bucket = new TokenBucket(burstBytes, rateBytesPerSecond);
    this.jobs = new Map();
    this.nextJobSequence = 1;
    this.cursorByPriority = new Map();
    this.priorityCycle = [
      TRAFFIC_PRIORITY.PACKAGE,
      TRAFFIC_PRIORITY.PACKAGE,
      TRAFFIC_PRIORITY.PACKAGE,
      TRAFFIC_PRIORITY.PACKAGE,
      TRAFFIC_PRIORITY.TEXT
    ];
    this.priorityCursor = 0;
    this.queuedBytes = 0;
    this.running = false;
  }

  enqueue({ jobId, priority, bytes, send, onError, onSent }) {
    if (!jobId || !Number.isInteger(bytes) || bytes <= 0 || bytes > this.bucket.capacity || typeof send !== 'function') {
      return false;
    }
    if (this.queuedBytes + bytes > TRAFFIC_MAX_QUEUE_BYTES) return false;

    let job = this.jobs.get(jobId);
    if (!job) {
      job = {
        id: jobId,
        priority: Number.isFinite(priority) ? priority : TRAFFIC_PRIORITY.TEXT,
        queue: [],
        queuedBytes: 0,
        closed: false,
        sequence: this.nextJobSequence++
      };
      this.jobs.set(jobId, job);
    }

    job.queue.push({ bytes, send, onError, onSent });
    job.queuedBytes += bytes;
    this.queuedBytes += bytes;
    this.pump();
    return true;
  }

  close(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return;
    job.closed = true;
    this.removeIfFinished(job);
  }

  cancel(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return;
    this.queuedBytes -= job.queuedBytes;
    this.jobs.delete(jobId);
  }

  removeIfFinished(job) {
    if (job.closed && job.queue.length === 0) this.jobs.delete(job.id);
  }

  selectJob() {
    const readyJobs = Array.from(this.jobs.values()).filter(job => job.queue.length > 0);
    if (readyJobs.length === 0) return null;
    const readyPriorities = new Set(readyJobs.map(job => job.priority));
    let priority = null;
    for (let i = 0; i < this.priorityCycle.length; i++) {
      const candidate = this.priorityCycle[this.priorityCursor % this.priorityCycle.length];
      this.priorityCursor = (this.priorityCursor + 1) % this.priorityCycle.length;
      if (readyPriorities.has(candidate)) {
        priority = candidate;
        break;
      }
    }
    if (priority === null) priority = Math.min(...readyPriorities);
    const candidates = readyJobs.filter(job => job.priority === priority).sort((a, b) => a.sequence - b.sequence);
    const cursor = this.cursorByPriority.get(priority) || 0;
    const job = candidates[cursor % candidates.length];
    this.cursorByPriority.set(priority, (cursor + 1) % candidates.length);
    return job;
  }

  pump() {
    if (this.running) return;
    this.running = true;

    const step = () => {
      this.bucket.refill();
      const job = this.selectJob();
      if (!job) {
        this.running = false;
        return;
      }

      const item = job.queue[0];
      if (this.bucket.tokens < item.bytes) {
        const deficit = item.bytes - this.bucket.tokens;
        setTimeout(step, Math.max(5, Math.ceil(deficit / this.bucket.fillRate * 1000)));
        return;
      }

      job.queue.shift();
      job.queuedBytes -= item.bytes;
      this.queuedBytes -= item.bytes;
      this.bucket.consume(item.bytes);

      try {
        item.send();
        if (typeof item.onSent === 'function') item.onSent();
      } catch (error) {
        if (typeof item.onError === 'function') item.onError(error);
      }

      this.removeIfFinished(job);
      setImmediate(step);
    };

    step();
  }
}

const egressScheduler = new TrafficScheduler('egress');
const ingressScheduler = new TrafficScheduler('ingress');

// 远程控制传输只在服务端转发，不在内存中拼接完整文件。
const remoteTransfers = new Map();
const remoteCommandTimers = new Map();

function makeRemoteTransferKey(senderSocketId, targetSocketId, requestId) {
  return `${senderSocketId}:${targetSocketId}:${requestId}`;
}

function makeRemoteCommandKey(mobileSocketId, requestId) {
  return `${mobileSocketId}:${requestId}`;
}

function getRemoteCommand(mobileSocketId, requestId, desktopSocketId) {
  const command = remoteCommandTimers.get(makeRemoteCommandKey(mobileSocketId, requestId));
  if (!command || (desktopSocketId && command.desktopSocketId !== desktopSocketId)) return null;
  return command;
}

function clearRemoteCommand(mobileSocketId, requestId, desktopSocketId) {
  const key = makeRemoteCommandKey(mobileSocketId, requestId);
  const command = remoteCommandTimers.get(key);
  if (!command || (desktopSocketId && command.desktopSocketId !== desktopSocketId)) return false;
  clearTimeout(command.timer);
  remoteCommandTimers.delete(key);
  return true;
}

function cancelRemoteTransfer(key, message, notify = true) {
  const transfer = remoteTransfers.get(key);
  if (!transfer) return;
  transfer.failed = true;
  remoteTransfers.delete(key);
  const desktop = io.sockets.sockets.get(transfer.desktopSocketId);
  // 尚未获准转发的分片会随入口队列一起删除，必须直接释放发送端等待的回执。
  for (const sequence of transfer.pendingAcks) {
    emitRemoteChunkAck(desktop, transfer.requestId, sequence, false, message || '传输已停止');
  }
  transfer.pendingAcks.clear();
  ingressScheduler.cancel(transfer.ingressJobId);
  egressScheduler.cancel(transfer.egressJobId);
  clearRemoteCommand(transfer.mobileSocketId, transfer.requestId, transfer.desktopSocketId);
  if (notify) {
    const mobileSocket = io.sockets.sockets.get(transfer.mobileSocketId);
    if (mobileSocket?.connected) emitMobileCommandError(mobileSocket, transfer.requestId, message || '远程数据传输失败');
  }
}

function cleanupRemoteTransfers() {
  const now = Date.now();
  for (const [key, transfer] of remoteTransfers.entries()) {
    if (now - transfer.updatedAt > TRAFFIC_TRANSFER_TIMEOUT) cancelRemoteTransfer(key, '远程数据传输超时');
  }
}

function getPackageRouteType(req) {
  const requestPath = req.path.toLowerCase().replace(/\/$/, '');
  if (requestPath === '/client/mojang.zip' ||
      requestPath === '/server/client/mojang.zip' ||
      requestPath === '/mojang.zip' ||
      requestPath === '/jsscript/artifactsgrouppurchasing.zip') {
    return 'package';
  }
  return null;
}

// HTTP 大文件进入统一出口调度器，普通 API 和控制消息不经过此队列。
function bandwidthLimitMiddleware(req, res, next) {
  const routeType = getPackageRouteType(req);
  if (!routeType) {
    next();
    return;
  }

  const jobId = `http:${Date.now()}:${crypto.randomBytes(8).toString('hex')}`;
  const originalWrite = res.write.bind(res);
  const originalEnd = res.end.bind(res);
  let ended = false;
  let pendingChunks = 0;
  let endArgs = null;
  let responseClosed = false;

  const finishResponse = () => {
    if (!ended || pendingChunks > 0 || responseClosed) return;
    egressScheduler.close(jobId);
    originalEnd(...(endArgs || []));
    endArgs = null;
  };

  const enqueueBuffer = (buffer, callback) => {
    if (!buffer.length) {
      if (typeof callback === 'function') queueMicrotask(callback);
      return true;
    }
    for (let offset = 0; offset < buffer.length; offset += TRAFFIC_CHUNK_BYTES) {
      const chunk = buffer.subarray(offset, Math.min(offset + TRAFFIC_CHUNK_BYTES, buffer.length));
      const isLastPart = offset + chunk.length >= buffer.length;
      pendingChunks++;
      const accepted = egressScheduler.enqueue({
        jobId,
        priority: TRAFFIC_PRIORITY.PACKAGE,
        bytes: chunk.length,
        send: () => originalWrite(chunk),
        onSent: () => {
          pendingChunks--;
          if (isLastPart && typeof callback === 'function') callback();
          res.emit('drain');
          finishResponse();
        },
        onError: error => {
          responseClosed = true;
          res.destroy(error);
        }
      });
      if (!accepted) {
        responseClosed = true;
        res.destroy(new Error('出口流量队列已满'));
        return false;
      }
    }
    return true;
  };

  res.write = (chunk, encoding, callback) => {
    if (typeof encoding === 'function') {
      callback = encoding;
      encoding = undefined;
    }
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
    const accepted = enqueueBuffer(buffer, callback);
    return accepted && egressScheduler.queuedBytes < TRAFFIC_CHUNK_BYTES * 8;
  };

  res.end = (chunk, encoding, callback) => {
    if (typeof chunk === 'function') {
      callback = chunk;
      chunk = undefined;
      encoding = undefined;
    } else if (typeof encoding === 'function') {
      callback = encoding;
      encoding = undefined;
    }
    if (chunk) enqueueBuffer(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
    ended = true;
    endArgs = typeof callback === 'function' ? [callback] : [];
    finishResponse();
    return res;
  };

  res.once('close', () => {
    responseClosed = true;
    egressScheduler.cancel(jobId);
  });

  next();
}

// 数据文件路径
const DATA_DIR = path.join(__dirname, 'data');
const ROOMS_FILE = path.join(DATA_DIR, 'rooms.json');
const PLACEHOLDER_FILE = path.join(DATA_DIR, 'placeholder_rides.json');
const USER_ACCOUNTS_FILE = path.join(DATA_DIR, 'user_accounts.json');
const selfUnfreezeDir = path.join(DATA_DIR, 'self-unfreeze');
const VERSIONS_FILE = path.join(DATA_DIR, 'versions.json');
const ADMIN_ACCOUNTS_FILE = path.join(DATA_DIR, 'adminAccounts.json');
const logDir = path.join(__dirname, 'log');
const rideRecordsDir = path.join(__dirname, 'rideRecords');
const rideProgressDir = path.join(rideRecordsDir, 'progress');
const entryReceiptDir = path.join(DATA_DIR, 'ride-entry-receipts');
const pendingEntryReceipts = new Map();
const gainRecordsDir = path.join(__dirname, 'gainRecords');

const MAX_UPLOAD_SIZE = 500 * 1024 * 1024;
const MAX_UPLOAD_CHUNKS = 10000;
const UPLOAD_TIMEOUT = 10 * 60 * 1000;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const VERSION_PATTERN = /^\d+(?:\.\d+){1,3}$/;

function createUploadStorage() {
  return { chunks: [], totalSize: 0, fileName: '', ownerSocketId: null, startedAt: 0, updatedAt: 0, trafficJobId: null };
}

// 默认版本号
const DEFAULT_VERSIONS = {
  clientVersion: '1.0.0',
  groupPurchasingVersion: '1.0.0'
};

// 动态版本号（从文件加载）
let versions = { ...DEFAULT_VERSIONS };

// 上传存储（用于分片上传）
const uploadStorage = {
  clientPackage: createUploadStorage(),
  groupPurchasingPackage: createUploadStorage()
};

// 下载锁（上传时锁定下载）
const downloadLocks = {
  client: false,
  groupPurchasing: false
};

function resetUploadStorageState(storage) {
  if (storage.trafficJobId) ingressScheduler.cancel(storage.trafficJobId);
  storage.chunks = [];
  storage.totalSize = 0;
  storage.fileName = '';
  storage.ownerSocketId = null;
  storage.startedAt = 0;
  storage.updatedAt = 0;
  storage.trafficJobId = null;
}

function resetUploadStorage(key) {
  if (key === 'clientPackage' || key === 'groupPurchasingPackage') {
    resetUploadStorageState(uploadStorage[key]);
    downloadLocks[key === 'clientPackage' ? 'client' : 'groupPurchasing'] = false;
  } else {
    if (uploadStorage[key]?.trafficJobId) ingressScheduler.cancel(uploadStorage[key].trafficJobId);
    delete uploadStorage[key];
  }
}

function scheduleUploadIngress(storage, storageKey, socketId, bytes, isLastChunk) {
  if (!Number.isInteger(bytes) || bytes <= 0) return Promise.reject(new Error('上传分片大小无效'));
  if (!storage.trafficJobId) storage.trafficJobId = `upload:${socketId}:${storageKey}:${storage.startedAt || Date.now()}`;
  const jobId = storage.trafficJobId;
  const partCount = Math.ceil(bytes / TRAFFIC_CHUNK_BYTES);
  return new Promise((resolve, reject) => {
    let remaining = partCount;
    let failed = false;
    const fail = error => {
      if (failed) return;
      failed = true;
      ingressScheduler.cancel(jobId);
      reject(error instanceof Error ? error : new Error('上传入口调度失败'));
    };
    for (let offset = 0; offset < bytes; offset += TRAFFIC_CHUNK_BYTES) {
      const partSize = Math.min(TRAFFIC_CHUNK_BYTES, bytes - offset);
      const accepted = ingressScheduler.enqueue({
        jobId,
        priority: TRAFFIC_PRIORITY.PACKAGE,
        bytes: partSize,
        send: () => {},
        onSent: () => {
          remaining--;
          if (!failed && remaining === 0) resolve();
        },
        onError: fail
      });
      if (!accepted) {
        fail(new Error('服务端上传流量队列已满'));
        return;
      }
    }
    if (isLastChunk) ingressScheduler.close(jobId);
  });
}

// 下载跟踪（用于终止正在进行的下载）
const activeDownloads = new Map();

// 终止指定类型的所有下载
function terminateDownloads(type) {
  const downloadsToTerminate = [];
  
  // 收集要终止的下载
  for (const [downloadId, downloadInfo] of activeDownloads.entries()) {
    if (downloadInfo.type === type) {
      downloadsToTerminate.push(downloadId);
    }
  }
  
  // 终止下载
  for (const downloadId of downloadsToTerminate) {
    const downloadInfo = activeDownloads.get(downloadId);
    if (downloadInfo && downloadInfo.response) {
      try {
        const response = downloadInfo.response;
        if (response.headersSent) {
          response.destroy(new Error('上传开始，下载已终止'));
        } else {
          response.status(409).json({
            error: 'download-terminated',
            message: '上传开始，下载已终止'
          });
        }
        log(`终止下载: ${downloadId} (${type})，正在更新安装包`, LOG_TYPES.FILE);
      } catch (error) {
        log(`终止下载失败: ${downloadId}, 错误: ${error.message}`, LOG_TYPES.ERROR);
      } finally {
        // 从跟踪表中移除
        activeDownloads.delete(downloadId);
      }
    }
  }
  
  return downloadsToTerminate.length;
}

// 上传时间跟踪

// 管理员账号（从 data/adminAccounts.json 读取）
let adminAccounts = {};

// ==================== 3. 数据结构定义 ====================
let rooms = [];
let userAccounts = {};
let dataChangeTimer = null;

const userConnections = new Map();
const adminConnections = new Map();
const roomUsers = new Map();
const loginKeys = new Map();
const pendingCrashRides = new Map();
const gainReportKeys = new Set();
const gainWarningValues = new Map();
const roomRideCheckTimers = new Map();
const rideRecords = [];
// 记录本轮实际创建的车次编号，从磁盘重新读取同一车次时仍能判断所属运行周期。
const currentProcessRideIds = new Set();
const crashFreezeState = new WeakMap();
// 首次上报和解冻按服务端接收顺序划界，避免同一毫秒内的操作混淆。
let crashReportSequence = 0;

// 至冬盗罐以发车记录为准，运行状态与积分结论分开。
const Jar = (() => {
  const activationFile = path.join(DATA_DIR, 'jar-activations.json');
  const runs = new Map(), totals = new Map(), provided = new Set();
  const items = new Set('冒险家怀表 冒险家金杯 冒险家头带 冒险家尾羽 冒险家之花 幸运儿绿花 幸运儿沙漏 幸运儿银冠 幸运儿鹰羽 幸运儿之杯 游医的方巾 游医的怀钟 游医的枭羽 游医的药壶 游医的银莲'.split(' '));
  const dayOf = time => new Date(time + 14400000).toISOString().slice(0, 10);
  const key = (day, uid) => day + '/' + uid;
  const activations = new Map();
  const isJar = room => room?.type === 'jar';
  const identity = data => data.roomType === 'jar' ? { roomType: 'jar', hostOnly: data.hostOnly } : {};
  const validUid = uid => /^\d{8,10}$/.test(uid);
  const live = state => ['entering', 'running', 'leaving'].includes(state.phase);
  const pending = state => state.phase === 'reporting' && state.settlement === 'pending';
  const occupied = (uid, socketId) => [...runs.values()].some(({ riders, jar }) =>
    (live(jar) || pending(jar)) && riders.some((r, i) => r.uid === uid || (live(jar) && jar.sockets[i] === socketId)));

  function load() {
    if (fs.existsSync(activationFile)) {
      for (const [uid, value] of Object.entries(JSON.parse(fs.readFileSync(activationFile, 'utf8')))) activations.set(uid, value);
    }
  }

  function index(ride) {
    const j = ride.jar;
    if (!j) return;
    if (j.permitAt) provided.add(key(j.day, ride.riders[0].uid));
    if (j.settlement === 'paid') {
      for (const { uid } of ride.riders) {
        const id = key(j.day, uid);
        if (!totals.has(id)) totals.set(id, new Set());
        totals.get(id).add(ride.rideId);
      }
    }
    runs.set(ride.rideId, ride);
  }

  function eligibility(uid, accountId, hostOnly = false) {
    const day = getTodayDateStr(), id = key(day, uid);
    const count = totals.get(id)?.size || 0;
    const record = activations.get(uid);
    const activated = record?.day === day && record.accountId === accountId;
    const used = provided.has(id);
    const available = count < 6 && Boolean(userAccounts[accountId]) && !userAccounts[accountId].isFrozen;
    const host = available && activated && !used;
    const member = available && !hostOnly && (userAccounts[accountId].points ?? 0) >= 0;
    const reason = count >= 6 ? '今日盗罐已满六次' : host || member ? '' :
      (hostOnly ? '不当队员' : '积分不足，不能当队员') + (used ? '，今日已当过地主' : '，尚未激活本世界');
    return { day, count, activated, used, host, member, reason, lastStart: record?.accountId === accountId ? record.start : 0 };
  }

  function validate(user, config) {
    if (!config || isJar(config) !== (user.roomType === 'jar')) return '房间玩法已改变，请重新选择';
    if (!isJar(config)) return '';
    const sender = getConnectionBySocketId(user.socketId);
    if (config.count !== 4 || typeof user.hostOnly !== 'boolean' || !validUid(user.uid) ||
        sender?.accountId !== user.accountId || !sender.connection.jarProtocol || !sender.connection.supportsRidePrecheck)
      return '盗罐需要新版桌面、正确的游戏 UID 和明确的跟跑设置';
    return eligibility(user.uid, user.accountId, user.hostOnly).reason;
  }

  function select(config, users, selectMembers, allowPartial = false) {
    const seats = users.filter(user => !validate(user, config) && userAccounts[user.accountId].rooms?.includes(config.name) !== false)
      .map(user => ({ user, ...eligibility(user.uid, user.accountId, user.hostOnly) }));
    // 队列已按本次入房顺序排列。先定地主，不能为凑满四人改选后来的地主。
    const host = seats.find(s => s.host)?.user;
    if (!host) return { missingRole:'host' };
    const candidates = seats.filter(s => s.member && s.user !== host).map(s => s.user);
    const teamMembers = selectMembers(host, candidates);
    return allowPartial || teamMembers.length === 3 ? { host, teamMembers } : { missingRole:'member' };
  }

  // 通道校验值与连接号只在服务端使用，公开详情保留匹配席位和游戏位置。
  function detail(j, riders, accountId) {
    if (!j) return {};
    const { hashes, sockets, ...jar } = j;
    if (accountId != null && jar.counts) {
      jar.counts = jar.counts.map((count, i) => riders[i]?.accountId === accountId ? count : null);
    }
    return { jar };
  }

  function write(ride, jar, patch = {}) {
    for (const seat of ride.riders) {
      const account = userAccounts[seat.accountId];
      if (account?.pendingRideWrites?.[ride.rideId]) flushAccountRideWrites(account);
    }
    const record = { jar, ...patch };
    saveRideRecord(ride, record);
    Object.assign(ride, record);
    index(ride);
    if (patch.status) log('盗罐阶段 ' + jar.phase + '，结算 ' + jar.settlement, LOG_TYPES.RIDE, { rideId: ride.rideId });
  }

  function start(ride) {
    const { record, riders, placeholderKeys } = ride;
    const { forcedSeats } = record.rideInfo;
    if (riders.length !== (forcedSeats ?? 4) || riders.length < 1 || riders.length > 4 ||
        riders.some(r => !placeholderKeys?.has(r.uid))) throw new Error('盗罐启动回执不完整');
    const now = Date.now();
    write(record, {
      ...(forcedSeats ? { forcedSeats } : {}),
      day: record.rideInfo.day, hostOnly: record.rideInfo.host.hostOnly, phase: 'entering', settlement: 'pending',
      entryUntil: now + 600000, expires: now + 5400000,
      sockets: riders.map(r => r.socketId), hashes: riders.map(r => placeholderKeyHash(placeholderKeys.get(r.uid))),
      entered: {}, reports: [], stages: [], finished: [], left: [], detection: {}
    }, { status: 'jar-entering', charged: false, basePoints: {} });
  }

  function settle(ride, j, proof) {
    if (j.settlement !== 'pending' || !j.permitAt) return;
    j.proof = proof;
    j.settlement = 'paid';
    j.deltas = ride.riders.map((_, i) => i === 0 ? ride.riders.length - 1 : -1);
    const changes = Object.create(null);
    const entries = ride.riders.map(({ accountId, uid }, i) => {
      if (!isOriginalRideAccount(ride, accountId)) throw new Error('原席位账号已变更');
      changes[accountId] ??= { ...userAccounts[accountId] };
      return applyPointChange(changes[accountId], 'jar', j.deltas[i], { accountId, uid, seat: i + 1 });
    });
    j.counts = ride.riders.map(r => (totals.get(key(j.day, r.uid))?.size || 0) + 1);
    commitRidePoints(ride, { jar: copy(j), pointEntries: entries }, changes);
    index(ride);
    for (const e of entries) {
      log('盗罐有效车，席位 ' + e.seat + ' 积分 ' + e.before + ' → ' + e.after, LOG_TYPES.RIDE,
        { accountId: e.accountId, rideId: ride.rideId, uid: e.uid });
    }
    for (const id of Object.keys(changes)) sendAccountState(id);
  }

  function openStage(j, expected, now) {
    j.stages.push({ expected, ready: [], skipped: [], done: [], noProgressUntil: now + 600000 });
  }

  function advance(ride, j, now) {
    const guests = ride.riders.slice(1).map(r => r.uid);
    if (j.phase === 'entering') {
      if (now >= j.entryUntil) {
        j.phase = 'cancelled';
        j.settlement = 'crashPending';
        const reports = j.reports.filter(r => r.crashType !== 'playerTimeoutEnterWorld' || !j.entered[r.uid]);
        write(ride, j, { status: 'jar-cancelled', pendingCrashReports: reports, crashDeadline: j.evidenceUntil || j.entryUntil + 120000 });
        restoreCrashWindow(ride, ++crashReportSequence);
        return;
      }
      if (j.hostReady && (j.verified || guests.every(uid => j.entered[uid])) && !j.missing?.length) {
        j.permitAt = now;
        const runners = ride.riders.slice(j.hostOnly ? 1 : 0).map(r => r.uid);
        // 单独发车且不跟跑的地主直接收尾，不等待空席，也无需接管。
        j.phase = runners.length ? 'running' : 'leaving';
        if (runners.length) openStage(j, runners, now);
      }
    }
    if (j.phase === 'running') {
      const stage = j.stages.at(-1);
      const active = ids => ids.filter(uid => !j.finished.includes(uid));
      // 下一段首人先到立即计集合时间，否则等上一段结束后才计无进展时间。
      const prior = j.stages.at(-2);
      if (prior && !stage.noProgressUntil && !stage.until &&
          (now >= prior.finishUntil || active(prior.release).every(uid => prior.done.includes(uid)))) {
        stage.noProgressUntil = now + 600000;
      }
      if (!stage.release && (now >= (stage.until || stage.noProgressUntil || Infinity) ||
          active(stage.expected).every(uid => stage.ready.includes(uid) || stage.skipped.includes(uid)))) {
        stage.release = active(stage.ready);
        stage.releasedAt = now;
        stage.missed = stage.expected.filter(uid => !stage.release.includes(uid));
        stage.finishUntil = now + 600000;
      }
      if (stage.release) {
        const next = active(stage.release);
        const done = next.every(uid => stage.done.includes(uid));
        if (!active(ride.riders.slice(j.hostOnly ? 1 : 0).map(r => r.uid)).length ||
            (!stage.ready.length && !stage.skipped.length) ||
            (j.stages.length === 7 && (done || now >= stage.finishUntil))) {
          j.phase = 'leaving';
          j.leaveUntil = now + 120000;
        } else if (j.stages.length < 7) {
          openStage(j, next.length ? next : active(stage.expected), now);
          if (!done) delete j.stages.at(-1).noProgressUntil;
        }
      }
      if (j.phase === 'running' && now >= j.expires - 120000) {
        j.phase = 'leaving';
        j.leaveUntil = j.expires;
      }
    }
    if (j.phase === 'leaving' && (guests.every(uid => j.left.includes(uid)) || now >= j.leaveUntil)) {
      j.unconfirmed = guests.filter(uid => !j.left.includes(uid));
      j.endedAt = now;
      if (!guests.length) j.settlement = 'solo';
      else j.reportUntil = now + 120000;
      j.phase = j.settlement === 'pending' ? 'reporting' : 'ended';
    }
    if (j.phase === 'reporting' && (now >= j.reportUntil || j.settlement !== 'pending')) {
      j.phase = 'ended';
      if (j.settlement === 'pending') j.settlement = 'empty';
    }
    const previous = ride.jar;
    if (JSON.stringify(previous) === JSON.stringify(j)) return;
    const status = j.phase === 'ended' ? 'completed' : 'jar-' + j.phase;
    write(ride, j, status === ride.status ? {} : { status });
    if (live(previous) && !live(j)) for (const name of roomUsers.keys()) scheduleRideCheck(name);
  }

  const copy = state => JSON.parse(JSON.stringify(state));
  function tick() {
    for (const ride of runs.values()) {
      const j = ride.jar;
      if (live(j) || pending(j)) {
        try { advance(ride, copy(j), Date.now()); }
        catch (error) { handleError(error, '盗罐进度保存'); }
      } else if (Date.now() - ride.createdAt > 86400000 && !pendingCrashRides.has(ride.rideId)) runs.delete(ride.rideId);
    }
  }

  function request(socket, data) {
    const sender = requireAuthenticated(socket);
    const uid = String(data.uid), now = Date.now();
    const reply = body => socket.emit('message', { type: 'jar-result', requestId: data.requestId,
      uid, rideId: data.rideId, serverNow: now, ...body });
    const fail = reason => reply({ ok: false, reason });
    if (!sender || sender.isAdmin || !validUid(uid)) return fail('无效的账号或 UID');
    const { accountId, connection } = sender;
    const { action, rideId, stage } = data;
    const status = () => eligibility(uid, accountId, data.hostOnly);
    if (action === 'query') return reply({ ok: true, ...status() });
    if (connection.isMobile || !connection.jarProtocol) return fail('请使用支持盗罐的桌面端');
    try {
      if (action === 'activate') {
        const { source, start, end } = data;
        if (!['bulk', 'jar'].includes(source) || data.route !== 'winter-1' || data.success !== true ||
            !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start || end > now + 30000 ||
            dayOf(end) > getTodayDateStr() || start < now - 48 * 3600000 || userAccounts[accountId]?.isFrozen)
          return fail('激活记录无效');
        const old = activations.get(uid);
        if (old?.day === dayOf(end) && old.accountId !== accountId) return fail('该 UID 当天已由其他账号激活');
        if (!old || (start > old.start && end > old.end)) {
          const record = { accountId, source, start, end, day: dayOf(end) };
          saveDataSync(activationFile, { ...Object.fromEntries(activations), [uid]: record });
          activations.set(uid, record);
          for (const name of roomUsers.keys()) scheduleRideCheck(name);
          if ([...roomUsers.values()].some(room => room.users.some(item => item.uid === uid && item.roomType === 'jar'))) {
            sendRoomsStatusToAll();
          }
        }
        return reply({ ok: true, ...status() });
      }
      const ride = runs.get(rideId);
      if (!ride) return fail(RideManager.activeRides.has(rideId) ? '等待四端启动' : '未找到盗罐车次');
      const index = ride.riders.findIndex(r => r.uid === uid && r.accountId === accountId);
      if (index < 0 || typeof data.key !== 'string' || !isOriginalRideAccount(ride, accountId) ||
          ride.jar.hashes[index] !== placeholderKeyHash(data.key)) return fail('车次或席位不匹配');
      advance(ride, copy(ride.jar), now);
      const j = copy(ride.jar);
      const host = index === 0, guests = ride.riders.slice(1).map(r => r.uid);
      j.sockets[index] = socket.id;
      const add = list => { if (!list.includes(uid)) list.push(uid); };
      const running = j.phase === 'running';
      const route = Number.isInteger(stage) && stage > 0 ? j.stages[stage - 1] : null;
      if (action === 'poll') {
        // 重连按原席位返回当前段，不补发已经错过的放行。
      } else if (['entering', 'cancelled'].includes(j.phase) &&
          ['host', 'entered', 'failed'].includes(action) && (action === 'host') === host) {
        if (j.phase === 'cancelled' && (!ride.crashDeadline || now >= ride.crashDeadline)) return fail('收证已结束');
        if (j.evidenceUntil && now >= j.evidenceUntil && action !== 'entered') return fail('收证已结束');
        if (host) {
          j.hostReady = true;
          if (Array.isArray(data.present)) {
            const ids = [...new Set(data.present.map(String))];
            if (!ids.length || data.confirmed !== true || ids.length !== data.present.length ||
                !ids.every(id => guests.includes(id))) return fail('地主复核名单与本车不符');
            j.missing = guests.filter(id => !ids.includes(id));
            j.verified = j.missing.length === 0;
            j.reports = j.reports.filter(r => r.uid !== uid);
            j.reports.push({ uid, accountId, reportedAt: now, crashType: 'waitForExpectedPlayers',
              enteredUids: ids, missingUids: j.missing });
          }
        } else if (action === 'entered') {
          if (![2, 3, 4].includes(data.player)) return fail('游戏位置无效');
          j.entered[uid] ??= { player: data.player, at: now };
          j.reports = j.reports.filter(r => r.uid !== uid);
          // 入场回执可能重复投递。较新的地主名单有冲突时，只接受地主再次完整复核。
        } else if (!j.entered[uid] && !j.reports.some(r => r.uid === uid))
          j.reports.push({ uid, accountId, reportedAt: now, crashType: 'playerTimeoutEnterWorld' });
        if (j.reports.length) j.evidenceUntil ??= now + 120000;
        if (j.phase === 'cancelled') {
          write(ride, j, { pendingCrashReports: j.reports });
          pendingCrashRides.get(rideId).reports = j.reports;
        }
      } else if (action === 'handoff' && host && j.hostOnly && running) {
        if (!['registered', 'closed', 'fallback'].includes(data.state)) return fail('交接状态无效');
        if (j.handoff !== 'closed') j.handoff = data.state;
      } else if (action === 'proof') {
        if (host || !j.permitAt || !route?.release?.includes(uid) || data.source !== 'obtained' ||
            !items.has(data.item) || data.route !== 'winter-1') return fail('没有本车已放行队员的获得证据');
        const proof = { uid, stage, item: data.item, at: now };
        if (j.phase === 'ended') {
          if (!j.lateProof) j.lateProof = proof;
        } else if (j.settlement === 'pending') settle(ride, j, proof);
      } else if (action === 'left' && !host && data.player === 0 && j.permitAt) {
        add(j.left);
        add(j.finished);
      } else if (action === 'finish' && j.permitAt && !(host && j.hostOnly)) {
        add(j.finished);
        j.detection[uid] = data.detector === false ? 'unavailable' : 'checked';
      } else if (running && !(host && j.hostOnly) && !j.finished.includes(uid) && route) {
        if (action === 'done' && route.release?.includes(uid)) add(route.done);
        else if (['ready', 'skip'].includes(action) && !route.release) {
          const prior = j.stages[stage - 2];
          if (prior?.release?.includes(uid) && !prior.done.includes(uid)) return fail('上一段未完成');
          if (!route.ready.includes(uid) && !route.skipped.includes(uid)) {
            add(action === 'ready' ? route.ready : route.skipped);
            if (action === 'ready') route.until ??= now + 60000;
          }
        } else if (!route.release) return fail('当前段尚未放行');
      } else if (!['host', 'entered', 'failed', 'ready', 'skip', 'done', 'handoff'].includes(action))
        return fail('当前阶段不接受此操作');
      advance(ride, j, now);
      const state = ride.jar;
      reply({ ok: true, ...status(), ...detail(state, ride.riders, accountId), canClose: host && state.hostOnly &&
        state.phase === 'running' && state.handoff === 'registered' });
    } catch (error) {
      handleError(error, '盗罐请求');
      reply({ ok: false, retry: true, reason: '记录暂未保存，请重试' });
    }
  }

  return { load, index, start, request, tick, detail, eligibility, validate, select, occupied, identity, isJar };
})();


// 首程奖励仍按服务端运行周期计算。同名重建的账号不继承旧账户的领取状态。
const firstRideBonusUsers = new WeakSet();

// ==================== 发车管理模块 ====================
let groupPurchasingFrozen = false;

const RIDE_PROTECTION_MS = 120000;
const RideManager = {
  activeRides: new Map(),
  roomLocks: new Map(),
  onlineChecks: new Map(),
  pendingOnlineRequests: new Map(),
  recentCompletedRides: new Map(),
  protectedSockets: new Map(),
  launchRecoveries: new Map(),
  queueOrder: new WeakMap(),
  lastQueueOrder: 0,
  STATUS: {
    WAITING_FOR_READY: 'waiting_for_ready',
    IN_PROGRESS: 'in_progress',
    COMPLETED: 'completed',
    CANCELLED: 'cancelled'
  },

  createRideState(roomName, host, teamMembers) {
    const allRiders = [host, ...teamMembers];
    const removedUsersCache = this.removeRidersFromAllRooms(allRiders);
    
    return {
      roomName,
      host,
      teamMembers,
      riders: allRiders,
      status: this.STATUS.WAITING_FOR_READY,
      createdAt: Date.now(),
      timeoutId: null,
      readyStatus: new Map(),
      launchAckSeats: new Set(),
      cleanupSeats: new Set(),
      startedSeats: new Set(),
      removedUsersCache,
      memberImages: [],
      imageMetadata: new Map(),
      hostImageManifest: null,
      imageUnavailable: new Set(),
      imageNegotiationStarted: false
    };
  },

  removeRidersFromAllRooms(riders) {
    const cache = [];
    for (const [roomName, room] of roomUsers) {
      const selected = room.users.filter(user => riders.some(rider =>
        rider.uid === user.uid && rider.socketId === user.socketId && rider.accountId === user.accountId));
      if (!selected.length) continue;
      // 相同毫秒的排队项也有稳定顺序。跨车共享序号，以免后一车抽取时误把先前抽走的候补视为新人。
      for (const user of room.users) {
        if (!this.queueOrder.has(user)) this.queueOrder.set(user, ++this.lastQueueOrder);
      }
      // 同一 UID 可以同时排盗罐与团购。团购先发车时也要保留原盗罐席位的业务日。
      for (const user of selected) cache.push({ user, originalRoom: roomName,
        jarDay: user.roomType === 'jar' ? getTodayDateStr() : undefined });
      room.users = room.users.filter(user => !selected.includes(user));
    }
    return cache;
  },

  restoreRiders(ride, onlyReady = false) {
    const restored = [];
    for (const { user, originalRoom, jarDay } of ride.removedUsersCache || []) {
      const account = userAccounts[user.accountId];
      if (!account || account.isFrozen || (onlyReady && !ride.readyStatus?.get(user.uid)) ||
          !io.sockets.sockets.has(user.socketId) || !rooms.some(room => room.name === originalRoom) ||
          (account.rooms && !account.rooms.includes(originalRoom))) continue;
      if (Jar.validate(user, rooms.find(r => r.name === originalRoom)) ||
          (user.roomType === 'jar' && (ride.record.rideInfo.day ?? jarDay) !== getTodayDateStr())) continue;
      // 发车期间最后一名候补离开可能导致空队列被回收，房间配置仍在时允许重建。
      const queue = getOrCreateRoom(originalRoom).users;
      if (queue.some(item => item.uid === user.uid)) continue;
      if (user.roomType === 'jar') {
        // 盗罐取消恢复与手动重新上线一样，重新排在仍等待的玩家之后。
        this.queueOrder.delete(user);
        user.joinedAt = Date.now();
        queue.push(user);
      } else {
        const prior = this.queueOrder.get(user);
        const index = queue.findIndex(other => (this.queueOrder.get(other) ?? Infinity) > prior);
        queue.splice(index < 0 ? queue.length : index, 0, user);
      }
      restored.push(originalRoom);
      log(`已恢复排队：${originalRoom}`, LOG_TYPES.RIDE, { rideId: ride.record.rideId, uid: user.uid, accountId: user.accountId });
    }
    return restored;
  },

  // 桌面启动联机后会拒绝保护期内的下一车。同桌面的其他 UID 继续排队，到期再撮合。
  protectSocket(socketId, duration = RIDE_PROTECTION_MS) {
    this.clearProtection(socketId);
    const timer = timerManager.setTimeout(() => {
      if (this.protectedSockets.get(socketId) !== timer) return;
      this.protectedSockets.delete(socketId);
      for (const [name, room] of roomUsers) {
        if (room.users.some(item => item.socketId === socketId)) scheduleRideCheck(name);
      }
    }, duration);
    this.protectedSockets.set(socketId, timer);
  },

  clearProtection(socketId) {
    timerManager.clearTimeout(this.protectedSockets.get(socketId));
    this.protectedSockets.delete(socketId);
  },

  // 只保留原排队项，不保留发车图片。重排资格绑定本车、此账号和原桌面连接。
  beginLaunchRecovery(ride, seat) {
    const { uid, socketId, accountId } = seat;
    const rideId = ride.record.rideId;
    const account = userAccounts[accountId];
    const remainingMs = Math.max(0, ride.protectedUntil - Date.now());
    this.protectSocket(socketId, remainingMs);
    const entries = ride.removedUsersCache.filter(item => item.user.uid === uid &&
      ride.readyStatus.get(uid) && account && !account.isFrozen &&
      (!account.rooms || account.rooms.includes(item.originalRoom)) && rooms.some(room => room.name === item.originalRoom));
    const originalRooms = entries.map(item => item.originalRoom);
    if (entries.length) {
      const recovery = { seat, account, record: { rideId, roomName: ride.roomName, rideInfo: ride.record.rideInfo }, removedUsersCache: entries,
        until: ride.protectedUntil, cleaned: false };
      this.launchRecoveries.set(uid, recovery);
      // 无回执时仅释放资格，不能假定已安全关闭。正常重排仍以本车原保护截止时刻为准。
      recovery.timer = timerManager.setTimeout(() => {
        if (!recovery.cleaned) this.finishLaunchRecovery(recovery, '清理确认超时');
      }, RIDE_PROTECTION_MS);
      log(`等待取消车清理，原房间=${originalRooms.join('/')}，保护剩余=${remainingMs}毫秒`,
        LOG_TYPES.RIDE, { rideId, uid, accountId });
    }
    return { seatUid: uid, cleanup: true, remainingMs, originalRooms };
  },

  confirmLaunchCleanup(socket, message) {
    const { rideId, uid, success } = message;
    const recovery = this.launchRecoveries.get(uid);
    const sender = getConnectionBySocketId(socket.id);
    if (!recovery || recovery.cleaned || recovery.record.rideId !== rideId || typeof success !== 'boolean' ||
        recovery.seat.socketId !== socket.id || !sender || sender.isAdmin || sender.connection.isMobile ||
        sender.accountId !== recovery.seat.accountId) return;
    recordDesktopStep(rideId, uid, true, success, message.reasonCode);
    if (!success) {
      const reason = '本机清理失败：' + rideProblem(message.reasonCode);
      notifyRideProblem(recovery.seat, recovery.record.roomName, '车次 ' + rideId + ' 未自动重排，' + reason);
      return this.finishLaunchRecovery(recovery, reason);
    }
    recovery.cleaned = true;
    timerManager.clearTimeout(recovery.timer);
    log('取消车清理已确认', LOG_TYPES.RIDE, { rideId, uid, accountId: sender.accountId });
    const resume = () => {
      if (this.launchRecoveries.get(uid) !== recovery) return;
      const remaining = recovery.until - Date.now();
      if (remaining > 0) recovery.timer = timerManager.setTimeout(resume, remaining);
      else this.finishLaunchRecovery(recovery);
    };
    resume();
  },

  finishLaunchRecovery(recovery, reason = '', room = null) {
    const { seat, record: { rideId } } = recovery;
    const { uid, socketId, accountId } = seat;
    if (this.launchRecoveries.get(uid) !== recovery) return;
    const socket = io.sockets.sockets.get(socketId);
    const current = socket && getConnectionBySocketId(socketId);
    const sameOwner = current && !current.isAdmin && current.accountId === accountId && userAccounts[accountId] === recovery.account;
    if (room !== null) {
      recovery.removedUsersCache = recovery.removedUsersCache.filter(entry => entry.originalRoom !== room);
      if (recovery.removedUsersCache.length) {
        if (sameOwner) socket.emit('message', { type: 'ride-requeue', uid, rideId, reason,
          pendingRooms: recovery.removedUsersCache.map(entry => entry.originalRoom) });
        notifyRequeueMobiles(accountId);
        log(`已取消原房间重排：${reason}`, LOG_TYPES.RIDE, { rideId, uid, accountId, room });
        return;
      }
    }
    this.launchRecoveries.delete(uid);
    timerManager.clearTimeout(recovery.timer);
    if (!reason && (!sameOwner || !recovery.cleaned || recovery.account.isFrozen || this.isUserInAnyRide(uid) ||
        this.recentCompletedRides.get(uid)?.expires > Date.now())) reason = '席位已失效';
    const restored = reason ? [] : this.restoreRiders(recovery);
    if (restored.length) {
      setConnectionUserInfo(socketId, { uid, username: seat.username, roomName: restored[0] });
      sendRoomsStatusToAll();
      resetDataChangeTimer();
    } else {
      reason ||= '原房间已失效';
      notifyRequeueMobiles(accountId);
    }
    if (sameOwner) socket.emit('message', { type: 'ride-requeue', uid, rideId, reason, restored, pendingRooms: [] });
    log(restored.length ? `取消车已重排一次：${restored.join('/')}` : `取消车不再重排：${reason}`,
      LOG_TYPES.RIDE, { rideId, uid, accountId });
    for (const [name, queue] of roomUsers) {
      if (queue.users.some(user => user.socketId === socketId)) scheduleRideCheck(name);
    }
  },

  stopPendingQueues(matches, reason, room = null) {
    // 撤权后再授权、冻结后解冻、凌晨清场都不能恢复尚在等待电脑检查的旧请求。
    for (const check of this.onlineChecks.values()) {
      if (matches(check) && (room === null || check.room === room)) check.cancel(reason);
    }
    for (const recovery of this.launchRecoveries.values()) {
      if (matches(recovery.seat) && (room === null || recovery.removedUsersCache.some(item => item.originalRoom === room))) {
        this.finishLaunchRecovery(recovery, reason, room);
      }
    }
  },

  invalidateRoom(roomName, reason) {
    this.stopPendingQueues(() => true, reason, roomName);
    for (const [uid, pending] of this.pendingOnlineRequests) {
      pending.byRoom.delete(roomName);
      if (!pending.byRoom.size) this.pendingOnlineRequests.delete(uid);
    }
    for (const [rideId, ride] of this.activeRides) {
      ride.removedUsersCache = ride.removedUsersCache.filter(entry => entry.originalRoom !== roomName);
      if (ride.roomName === roomName && !ride.record.charged) this.handleRideCancel(rideId, reason);
    }
    // 取消准备中的车也会安排检查，最后再清理旧房名。
    if (roomRideCheckTimers.has(roomName)) {
      timerManager.clearTimeout(roomRideCheckTimers.get(roomName));
      roomRideCheckTimers.delete(roomName);
    }
  },

  scheduleAfterRide(ride) {
    const sockets = new Set(ride.riders.map(rider => rider.socketId));
    for (const [name, room] of roomUsers) {
      if (name === ride.roomName || room.users.some(item => sockets.has(item.socketId))) scheduleRideCheck(name);
    }
  },

  handleRideSuccess(rideId) {
    const ride = this.activeRides.get(rideId);
    if (!ride) return;
    
    ride.riders.forEach(rider => {
      if (this.pendingOnlineRequests.has(rider.uid)) {
        this.pendingOnlineRequests.delete(rider.uid);
        log(`发车成功，丢弃用户 ${rider.uid} 的缓存上线请求`, LOG_TYPES.INFO, { uid: rider.uid });
      }
    });
    
    const cooldownTime = 5 * 60 * 1000;
    ride.riders.forEach(rider => {
      this.recentCompletedRides.set(rider.uid, {
        expires: Date.now() + cooldownTime, rideId, accountId: rider.accountId
      });
      log(`用户 ${rider.uid} 进入发车冷却期，5分钟内不能再次上线`, LOG_TYPES.DEBUG, { uid: rider.uid });
    });
    
    if (!ride.record?.jar) rememberPlaceholderRide(rideId, ride);
    ride.status = this.STATUS.COMPLETED;
    this.activeRides.delete(rideId);
    timerManager.clearTimeout(ride.timeoutId);
    
    log(`发车 ${rideId} 已完成，${ride.riders.length} 个席位已启动，UID 冷却 5 分钟`, LOG_TYPES.RIDE, { rideId, room: ride.roomName });
    
    this.scheduleAfterRide(ride);
  },

  handleRideCancel(rideId, reason = 'unknown') {
    const ride = this.activeRides.get(rideId);
    if (!ride) return;
    
    timerManager.clearTimeout(ride.timeoutId);
    const duringLaunch = ride.status === 'waiting_for_launch';
    for (const rider of ride.riders) {
      const target = io.sockets.sockets.get(rider.socketId);
      if (!target) continue;
      const cleanup = duringLaunch && ride.cleanupSeats.has(rider.uid);
      if (duringLaunch && !cleanup) {
        log('客户端未协商取消清理，跳过自动重排', LOG_TYPES.RIDE, { rideId, uid: rider.uid, accountId: rider.accountId });
        const message = '车次 ' + rideId + ' 已取消，当前桌面版本不支持取消清理，请更新客户端并确认本机状态后手动上线';
        target.emit('message', { type: 'error', message });
        notifyRideProblem(rider, ride.roomName, message);
      }
      target.emit('message', { type: 'ride-cancel', rideId, reason,
        ...(cleanup ? this.beginLaunchRecovery(ride, rider) : {}) });
    }
    this.activeRides.delete(rideId);
    if (!duringLaunch) this.restoreRiders(ride, true);
    
    ride.riders.forEach(rider => {
      const pending = this.pendingOnlineRequests.get(rider.uid);
      if (!pending) return;
      this.pendingOnlineRequests.delete(rider.uid);
      if (duringLaunch) {
        log('启动取消，仅按原房间重排，丢弃发车中暂存的上线请求', LOG_TYPES.ONLINE, { rideId, uid: rider.uid });
        return;
      }
      // 取消可能来自其他席位退出或超时，明确拒绝准备的席位不应通过暂存请求重新上线。
      if (ride.readyStatus.get(rider.uid) === false) return;
      if (getConnectionBySocketId(pending.socket.id)?.accountId !== pending.accountId) return;
      for (const data of pending.byRoom.values()) handleUserOnline(data, pending.socket);
    });
    
    ride.status = this.STATUS.CANCELLED;
    
    updateRideRecordStatus(rideId, 'cancelled');
    sendRoomsStatusToAll();
    
    const unready = ride.riders.flatMap((seat, i) => ride.readyStatus.get(seat.uid) ? [] : [i + 1]);
    const launched = ride.riders.flatMap((seat, i) => ride.startedSeats.has(seat.uid) ? [i + 1] : []);
    log(`发车 ${rideId} 已取消: ${reason}，未计分，未就绪席位=${unready.join('/') || '无'}，已确认或免回执席位=${launched.join('/') || '无'}`,
      LOG_TYPES.RIDE, { rideId, room: ride.roomName });
    
    this.scheduleAfterRide(ride);
  },

  isUserInAnyRide(uid) {
    for (const [, ride] of this.activeRides.entries()) {
      if (ride.riders && ride.riders.some(rider => rider.uid === uid)) {
        return true;
      }
    }
    return false;
  },

  cacheOnlineRequest(uid, data, socket) {
    const pending = this.pendingOnlineRequests.get(uid) ||
      { socket, accountId: getConnectionBySocketId(socket.id).accountId, byRoom: new Map() };
    pending.byRoom.set(data.room, { ...data });
    this.pendingOnlineRequests.set(uid, pending);
    log('发车中暂存上线请求', LOG_TYPES.ONLINE, { uid, room: data.room, accountId: pending.accountId });
  },

  getRoomActiveRide(roomName) {
    for (const [rideId, ride] of this.activeRides.entries()) {
      if (ride.roomName === roomName) {
        return { rideId, ride };
      }
    }
    return null;
  },

  cleanExpiredCooldowns() {
    const now = Date.now();
    for (const [uid, cooldown] of this.recentCompletedRides.entries()) {
      if (now >= cooldown.expires) {
        this.recentCompletedRides.delete(uid);
      }
    }
  }
};

// ==================== 发车管理模块结束 ====================

// 发车已结算后只保留通知所需的席位。占位状态不进入计分、炸车归责或房间发车锁。
const placeholderRides = new Map();
const PLACEHOLDER_MS = 90 * 60 * 1000;
const PLACEHOLDER_RETENTION_MS = 2 * 60 * 60 * 1000;

function placeholderKeyHash(key) {
  return typeof key === 'string' && key.length === 36 ? crypto.createHash('sha256').update(key).digest('hex') : null;
}

// 只保存逐席凭据的摘要。连接和定时器属于当前进程，重启后由原桌面重新登记。
function savePlaceholderRides(rides = placeholderRides) {
  const records = Array.from(rides, ([rideId, state]) => ({
    rideId, createdAt: state.createdAt, expiresAt: state.expiresAt, released: [...state.released],
    seats: state.seats.map(({ uid, accountId, keyHash, player, registeredAt, until, finished, superseded }) =>
      ({ uid, accountId, keyHash, player, registeredAt, until, finished, superseded }))
  }));
  try {
    saveDataSync(PLACEHOLDER_FILE, records);
    return true;
  } catch {
    // saveDataSync 已记录原始错误。占位写入失败不能撤销已经完成的发车结算。
    return false;
  }
}

function schedulePlaceholderTimeout(seat) {
  const remaining = seat.until - Date.now();
  if (remaining <= 0) {
    seat.until = 0;
    return;
  }
  seat.timer = timerManager.setTimeout(() => {
    seat.until = 0;
    savePlaceholderRides();
    scheduleQueuedRideChecks();
  }, remaining);
}

function trackPlaceholderRide(rideId, state) {
  // 跑路线耗时过长时，仍须给已登记席位完整的 90 分钟。重启不重新起算两个期限。
  const remaining = () => {
    const now = Date.now();
    if (state.expiresAt > now) return state.expiresAt - now;
    return Math.max(...state.seats.map(seat => seat.until)) - now;
  };
  const delay = remaining();
  if (delay <= 0) return;
  placeholderRides.set(rideId, state);
  for (const seat of state.seats) if (seat.until) schedulePlaceholderTimeout(seat);
  function expire() {
    if (placeholderRides.get(rideId) !== state) return;
    const left = remaining();
    if (left > 0) return timerManager.setTimeout(expire, left);
    placeholderRides.delete(rideId);
    savePlaceholderRides();
  }
  timerManager.setTimeout(expire, delay);
}

async function loadPlaceholderRides() {
  const records = await loadData(PLACEHOLDER_FILE, []);
  const now = Date.now();
  let changed = false;
  const invalid = () => new Error('占位记录格式无效，保留原文件并停止启动');
  if (!Array.isArray(records)) throw invalid();
  for (const record of records) {
    const { rideId, seats, createdAt, expiresAt, released } = record || {};
    if (typeof rideId !== 'string' || !rideId || placeholderRides.has(rideId) ||
        !Number.isSafeInteger(createdAt) || !Number.isSafeInteger(expiresAt) || expiresAt <= 0 ||
        !Array.isArray(seats) || seats.length < 2 || seats.length > 20 || !Array.isArray(released)) throw invalid();
    const players = new Set();
    for (const [index, seat] of seats.entries()) {
      if (!isRecordMap(seat) || typeof seat.uid !== 'string' || !seat.uid || !seat.accountId ||
          (seat.keyHash !== null && (typeof seat.keyHash !== 'string' || !/^[a-f0-9]{64}$/.test(seat.keyHash))) ||
          (seat.registeredAt !== undefined && !Number.isSafeInteger(seat.registeredAt)) ||
          (seat.finished !== undefined && typeof seat.finished !== 'boolean') ||
          (seat.superseded !== undefined && typeof seat.superseded !== 'boolean') ||
          !Number.isInteger(seat.player) || seat.player < 0 || seat.player > seats.length ||
          (seat.player && (!seat.keyHash || (seat.player === 1) !== (index === 0) || players.has(seat.player))) ||
          !Number.isFinite(seat.until) || seat.until < 0 || (seat.until && (seat.player < 2 || seat.finished))) throw invalid();
      if (seat.player) players.add(seat.player);
      // 旧版只保存了已登记的 P 位。最早能证明的时间是本次恢复，不倒推到发车时。
      if (seat.player > 1 && seat.registeredAt === undefined) {
        seat.registeredAt = now;
        changed = true;
      }
      seat.socketId = null;
      seat.timer = null;
      // 服务器校时回拨时仍受最长时限约束，恢复后的截止时间只可提前。
      const until = seat.superseded || seat.until <= now ? 0 : Math.min(seat.until, now + PLACEHOLDER_MS);
      if (seat.until !== until) changed = true;
      seat.until = until;
    }
    if (released.some(pair => !Array.isArray(pair) || pair.length !== 2 || !Number.isInteger(pair[0]) ||
        pair[0] < 2 || pair[0] > seats.length || typeof pair[1] !== 'boolean')) throw invalid();
    const deadline = Math.min(expiresAt, now + PLACEHOLDER_RETENTION_MS);
    if (deadline !== expiresAt) changed = true;
    trackPlaceholderRide(rideId, { seats, createdAt, expiresAt: deadline, released: new Map(released) });
  }
  if (changed || records.length > placeholderRides.size) savePlaceholderRides();
  if (placeholderRides.size) log(`重启恢复 ${placeholderRides.size} 辆车的占位交接记录`, LOG_TYPES.RIDE);
}

// 进场可能晚于五分钟冷却。后车已启动时，旧车不能再凭迟到的登记接管这个 UID 或桌面。
function replacedPlaceholderSeats(riders) {
  const replaced = [];
  for (const [rideId, state] of placeholderRides) {
    for (const seat of state.seats) {
      if (!seat.finished && !seat.superseded && riders.some(r => r.uid === seat.uid || r.socketId === seat.socketId)) {
        replaced.push([rideId, seat.uid]);
      }
    }
  }
  return replaced;
}

function supersedePlaceholderSeats(replaced) {
  let found = false;
  for (const [rideId, uid] of replaced) {
    const seat = placeholderRides.get(rideId)?.seats.find(item => item.uid === uid);
    if (!seat) continue;
    seat.superseded = true;
    seat.until = 0;
    if (seat.timer) timerManager.clearTimeout(seat.timer);
    found = true;
  }
  return found;
}

function rememberPlaceholderRide(rideId, ride) {
  if (!ride.placeholderKeys?.has(ride.host.uid) || ride.placeholderKeys.size < 2) return;
  const seats = ride.riders.map(({ uid, accountId, socketId }) => ({
    uid, accountId, socketId, keyHash: placeholderKeyHash(ride.placeholderKeys.get(uid)), player: 0, until: 0
  }));
  // 给进场、跑占位路线和网络重连留出时间。每名队员仍从自己实际到位时计 90 分钟。
  trackPlaceholderRide(rideId, { seats, released: new Map(), createdAt: ride.record.createdAt,
    expiresAt: Date.now() + PLACEHOLDER_RETENTION_MS });
  savePlaceholderRides();
}

function activePlaceholders(uids, except) {
  const busy = new Set();
  const now = Date.now();
  for (const state of placeholderRides.values()) {
    if (state === except) continue;
    const { seats, released } = state;
    for (const seat of seats) {
      if (seat.until <= now) continue;
      if (seat.socketId) busy.add(seat.socketId);
      uids?.add(seat.uid);
      if (!seats[0].finished && !released.has(seat.player)) {
        if (seats[0].socketId) busy.add(seats[0].socketId);
        uids?.add(seats[0].uid);
      }
    }
  }
  return busy;
}

function placeholderSeatInUse(state, seat, socketId) {
  if (seat.superseded) return true;
  const matches = other => other.uid === seat.uid || other.socketId === socketId;
  for (const ride of RideManager.activeRides.values()) {
    if (ride.riders.some(matches)) return true;
  }
  for (const recovery of RideManager.launchRecoveries.values()) {
    if (matches(recovery.seat)) return true;
  }
  const uids = new Set();
  return activePlaceholders(uids, state).has(socketId) || uids.has(seat.uid);
}

function handlePlaceholder(socket, message) {
  const { type, rideId, uid, player, placeholderKey } = message;
  const sender = requireAuthenticated(socket);
  if (!sender || sender.isAdmin || sender.connection.isMobile) return;
  const state = placeholderRides.get(rideId);
  const seat = state?.seats.find(item => item.uid === uid);
  const reply = (accepted, extra = {}) => socket.emit('message', {
    type: 'placeholder-ack', rideId, uid, player, request: type, accepted, ...extra
  });
  if (!state && RideManager.activeRides.has(rideId)) return reply(false, { retry: true });
  if (!seat?.keyHash || seat.keyHash !== placeholderKeyHash(placeholderKey) || seat.accountId !== sender.accountId ||
      !isOriginalRideAccount(state, seat.accountId)) return reply(false);
  // 断网后的新连接可能先于旧连接心跳过期。既不抢占旧连接，也不丢失重试机会。
  if (seat.socketId !== socket.id && io.sockets.sockets.has(seat.socketId)) {
    return reply(false, { retry: true });
  }
  const host = state.seats[0];
  const isHost = seat === host;
  const context = { rideId, uid, accountId: seat.accountId };
  if (!Number.isInteger(player) || player < 1 || player > state.seats.length ||
      (player === 1) !== isHost || (seat.player && seat.player !== player)) return reply(false);

  function notify(member) {
    if (!member.player || !state.released.has(member.player)) return;
    if (member.finished || member.until <= Date.now()) return '占位已结束';
    const client = io.sockets.sockets.get(member.socketId);
    if (!client?.connected) return '已保留通知，等待重连';
    client.emit('message', {
      type: 'placeholder-resume', rideId, uid: member.uid, player: member.player,
      abnormal: state.released.get(member.player)
    });
    return '已发送通知';
  }

  // 只有确有队员交接时，才让房主保留负责发送离场通知的 BGI。
  function hostGuardDeadline() {
    return Math.max(0, ...state.seats.map(s => state.released.has(s.player) ? 0 : s.until));
  }
  function refreshHostGuard() {
    if (host.finished) return;
    const deadline = hostGuardDeadline();
    io.sockets.sockets.get(host.socketId)?.emit('message', {
      type: 'placeholder-guard', rideId, uid: host.uid, player: 1, remainingMs: Math.max(0, deadline - Date.now())
    });
  }

  function validRelease() {
    return isHost && host.player === 1 && Array.isArray(message.released) && message.released.length <= 3 &&
      message.released.every(p => Number.isInteger(p) && p >= 2 && p <= state.seats.length);
  }

  function commitProgress(patch, release = false) {
    const released = new Map(state.released);
    const added = [];
    if (release) {
      // 进场顺序不一定等于发车顺序。按最初识别的 P 位转发，已踢出的成员不会因递补再次收到新通知。
      for (let p = 2; p <= state.seats.length; p++) {
        if (released.has(p) || (!message.released.includes(p) && message.all !== true)) continue;
        released.set(p, message.abnormal === true);
        added.push(p);
      }
    }
    if (!patch && !added.length) return true;
    // 先原子保存，再确认接管、转发离场或解锁。失败时让原桌面重试，保留此前的状态和定时器。
    const seats = state.seats.map(item => item === seat ? { ...seat, ...patch } : item);
    const next = new Map(placeholderRides).set(rideId, { ...state, seats, released });
    if (!savePlaceholderRides(next)) {
      reply(false, { retry: true });
      return false;
    }
    Object.assign(seat, patch);
    state.released = released;
    for (const p of added) {
      const member = state.seats.find(item => item.player === p);
      const result = member ? notify(member) : '保留通知等待登记';
      log(`房主已确认原 ${p}P 离场，${result}`, LOG_TYPES.RIDE, context);
    }
    return true;
  }

  if (type === 'placeholder-finished') {
    if (!seat.finished) {
      const release = message.released !== undefined;
      if (release && !validRelease()) return reply(false);
      if (!commitProgress({ finished: true, until: 0 }, release)) return;
      if (seat.timer) timerManager.clearTimeout(seat.timer);
      refreshHostGuard();
      // 房主停止脚本不代表队员已离场。已交接者仍等真实通知或自己的 90 分钟超时。
      log(isHost ? '房主已停止占位通知，不再接收新登记' :
        `占位 ${player}P 已结束：${message.success === true ? '已启动指定任务' : '未接管或已停止'}`, LOG_TYPES.RIDE, context);
      scheduleQueuedRideChecks();
    }
    return reply(true);
  }
  if (seat.finished || (!isHost && seat.player && seat.until <= Date.now())) return reply(false);

  if (type === 'placeholder-ready') {
    if (state.seats.some(other => other !== seat && (other.player === player ||
        (other.socketId === socket.id && other.player)))) return reply(false);
    // 只有本车房主脚本已通过启动声明，队员才可以交接。重连凭据逐车逐席分配。
    if (!isHost && !seat.player && host.finished && !state.released.has(player)) return reply(false);
    if (!isHost && !state.released.has(player) && (!host.player || !io.sockets.sockets.has(host.socketId))) {
      return reply(false, { retry: true });
    }
    // 冻结阻止新接管，已登记的席位仍可接收离场通知和结束占位。
    if (!seat.player && (userAccounts[seat.accountId].isFrozen || !isOriginalRideAccount(state, host.accountId) ||
        userAccounts[host.accountId].isFrozen)) return reply(false);
    if ((!seat.player || seat.socketId !== socket.id) && placeholderSeatInUse(state, seat, socket.id)) {
      return reply(false, { retry: !!seat.player && !seat.superseded });
    }
    if (!seat.player) {
      if (!isHost && !state.released.has(player) && placeholderSeatInUse(state, host, host.socketId)) return reply(false);
      const remaining = message.remainingMs;
      if (!isHost && (!Number.isFinite(remaining) || remaining <= 0 || remaining > PLACEHOLDER_MS)) return reply(false);
      // 登记时间与接管凭据同写，进度副本写入失败时仍能核对收证时限。
      const registeredAt = Date.now();
      if (!commitProgress({ player, registeredAt, until: isHost ? 0 : registeredAt + remaining })) return;
      if (!isHost) {
        schedulePlaceholderTimeout(seat);
        recordPlaceholderEntry(rideId, seat);
      }
      log(isHost ? '房主已声明支持占位通知' : `已登记游戏内 ${player}P 占位`, LOG_TYPES.RIDE, context);
    }
    seat.socketId = socket.id;
    refreshHostGuard();
    reply(true);
    if (!isHost) notify(seat);
    return;
  }

  if (type !== 'placeholder-release' || !validRelease()) return reply(false);
  const hostWasBusy = hostGuardDeadline() > Date.now();
  if (!commitProgress(null, true)) return;
  seat.socketId = socket.id;
  refreshHostGuard();
  // 队员可能离线，不能依赖他的结束回执唤醒房主所在的其他队列。
  if (hostWasBusy && hostGuardDeadline() <= Date.now()) {
    for (const [name, room] of roomUsers) {
      if (room.users.some(item => item.socketId === host.socketId || item.uid === host.uid)) scheduleRideCheck(name);
    }
  }
  reply(true, { released: [...state.released.keys()], all: message.all === true });
}

// 车号按北京时间的自然日分配，与凌晨四点的房间清理分开。
let dailyRideNumbers;

function getRideDateString(createdAt) {
  const date = getBeijingTime(new Date(createdAt));
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

function getRoomRideNumbers(dateStr) {
  if (dailyRideNumbers?.date === dateStr) return dailyRideNumbers.byRoom;

  const byRoom = new Map();
  const filePath = path.join(rideRecordsDir, `${dateStr}.json`);
  if (fs.existsSync(filePath)) {
    const records = readRideDay(filePath);
    for (const record of records) {
      if (typeof record?.rideId !== 'string') continue;
      const prefix = `${dateStr}-${record.roomName}-`;
      if (!record.rideId.startsWith(prefix)) continue;

      const rideNumber = Number(record.rideId.slice(prefix.length));
      if (Number.isSafeInteger(rideNumber) && rideNumber > (byRoom.get(record.roomName) || 0)) {
        byRoom.set(record.roomName, rideNumber);
      }
    }
  }
  dailyRideNumbers = { date: dateStr, byRoom };
  return byRoom;
}

// 加载发车记录
function loadRideRecords() {
  try {
    if (fs.existsSync(rideRecordsDir)) {
      const rideFiles = fs.readdirSync(rideRecordsDir).filter(file => file.endsWith('.json'));
      
      // 日文件按发车日期命名。迟到的报告会更新旧文件的修改时间。
      const files = rideFiles.filter(name => /^\d{4}-\d{2}-\d{2}\.json$/.test(name)).sort().reverse();
      const recentFiles = [];
      for (const file of files) {
        const day = readRideDay(path.join(rideRecordsDir, file));
        for (const ride of day) {
          indexRidePoints(ride);
          Jar.index(ride);
          if (ride.status !== 'crashed' && (ride.pendingCrashReports?.length || ride.jar?.settlement === 'crashPending')) restoreCrashWindow(ride);
        }
        if (rideRecords.length >= 1000) continue;
        recentFiles.push(file);
        day.sort((a, b) => a.createdAt - b.createdAt);
        rideRecords.push(...day.slice(-1000));
      }
      rideRecords.sort((a, b) => a.createdAt - b.createdAt);
      rideRecords.splice(0, Math.max(0, rideRecords.length - 1000));

      // 完整的当日文件用于恢复序号，即使部分发车记录已从内存缓存淘汰。
      getRoomRideNumbers(getRideDateString(Date.now()));
      log(`加载了 ${rideRecords.length} 条发车记录（来自 ${recentFiles.length} 个最新文件）`, LOG_TYPES.INFO);
    }
  } catch (error) {
    handleError(error, 'loadRideRecords');
    throw error;
  }
}

// ==================== 数据持久化模块 ====================
/**
 * 通过socket.id获取连接数据
 * @param {string} socketId - Socket ID
 * @returns {Object|null} 连接数据对象 { accountId, username, isAdmin, roomName, uid, socketId, connection }
 */
function getConnectionBySocketId(socketId) {
  // 先在userConnections中查找
  for (const [accountId, userConn] of userConnections.entries()) {
    const connection = userConn.connections.find(conn => conn.socketId === socketId);
    if (connection) {
      return {
        accountId,
        username: userConn.userInfo.username,
        isAdmin: false,
        roomName: connection.roomName || '',
        uid: connection.uid || '',
        username_current: connection.username || '',
        socketId,
        connectionId: connection.connectionId || '连接',
        connection
      };
    }
  }
  
  // 再在adminConnections中查找
  for (const [accountId, adminConn] of adminConnections.entries()) {
    const connection = adminConn.connections.find(conn => conn.socketId === socketId);
    if (connection) {
      return {
        accountId,
        username: adminConn.adminInfo.username,
        isAdmin: true,
        roomName: connection.roomName || '',
        uid: '',
        username_current: '',
        socketId,
        connectionId: connection.connectionId || '连接',
        connection
      };
    }
  }
  
  return null;
}

function emitSocketError(socket, message, requestType) {
  if (socket && socket.connected !== false) {
    const error = { type: 'error', message };
    if (requestType) error.requestType = requestType;
    socket.emit('message', error);
  }
}

function requireAuthenticated(socket) {
  const connection = socket && getConnectionBySocketId(socket.id);
  if (!connection) {
    emitSocketError(socket, '请先登录');
    return null;
  }
  return connection;
}

function requireAdmin(socket) {
  const connection = requireAuthenticated(socket);
  if (!connection || !connection.isAdmin) {
    if (connection) emitSocketError(socket, '权限不足');
    return null;
  }
  return connection;
}

function sendServerControlStatus(socket, requestType) {
  const status = { type: 'server-control-status', groupPurchasingFrozen };
  if (requestType) status.requestType = requestType;
  socket.emit('message', status);
}

function handleSetGroupPurchasingFrozen({ frozen }, socket) {
  const requestType = 'set-group-purchasing-frozen';
  const admin = requireAdmin(socket);
  if (!admin) return;
  if (typeof frozen !== 'boolean') {
    emitSocketError(socket, '请指定是否冻结团购发车', requestType);
    return;
  }

  if (groupPurchasingFrozen === frozen) {
    sendServerControlStatus(socket, requestType);
    return;
  }

  groupPurchasingFrozen = frozen;
  log(`管理员 ${admin.accountId} ${frozen ? '冻结' : '解冻'}团购发车`, LOG_TYPES.ADMIN);
  if (!frozen) scheduleQueuedRideChecks();

  sendServerControlStatus(socket, requestType);
  for (const adminAccount of adminConnections.values()) {
    for (const connection of adminAccount.connections) {
      if (connection.socketId === socket.id) continue;
      const adminSocket = io.sockets.sockets.get(connection.socketId);
      if (adminSocket) sendServerControlStatus(adminSocket);
    }
  }
}

function resolvePathWithin(baseDir, relativePath) {
  if (typeof relativePath !== 'string' || !relativePath) return null;
  const base = path.resolve(baseDir);
  const resolved = path.resolve(baseDir, relativePath);
  return resolved === base || resolved.startsWith(`${base}${path.sep}`) ? resolved : null;
}

function isValidDateString(value) {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

function isValidVersion(value) {
  return typeof value === 'string' && VERSION_PATTERN.test(value) && value.length <= 32;
}

function isValidRoomName(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 64 && !/[\\/\u0000-\u001f]/.test(value);
}

function uploadExpired(storage, now = Date.now()) {
  return storage.startedAt && now - (storage.updatedAt || storage.startedAt) > UPLOAD_TIMEOUT;
}

function validateUploadChunk(data, storage, expectedFileName, socket) {
  const { fileName, fileData, isFirstChunk, isLastChunk, offset, totalSize } = data || {};
  let hasActiveUpload = Boolean(storage.ownerSocketId && storage.startedAt);
  if (hasActiveUpload && uploadExpired(storage)) {
    resetUploadStorageState(storage);
    hasActiveUpload = false;
  }

  if (fileName !== expectedFileName || typeof fileData !== 'string' ||
      !Number.isInteger(offset) || offset < 0 || !Number.isInteger(totalSize) ||
      totalSize <= 0 || totalSize > MAX_UPLOAD_SIZE ||
      (!isFirstChunk && !storage.ownerSocketId) ||
      (!isFirstChunk && storage.ownerSocketId !== socket.id) ||
      (isFirstChunk && offset !== 0) ||
      (isFirstChunk && hasActiveUpload && storage.ownerSocketId !== socket.id) ||
      (!isFirstChunk && storage.totalSize !== totalSize) ||
      (!isFirstChunk && storage.fileName !== fileName)) {
    return false;
  }
  const buffer = Buffer.from(fileData, 'base64');
  if (!buffer.length || buffer.length > MAX_UPLOAD_SIZE || offset + buffer.length > totalSize) return false;
  if (isFirstChunk) {
    storage.chunks = [];
    storage.totalSize = totalSize;
    storage.fileName = fileName;
    storage.ownerSocketId = socket.id;
    storage.startedAt = Date.now();
    storage.updatedAt = storage.startedAt;
  }
  const expectedOffset = storage.chunks.reduce((sum, chunk) => sum + chunk.data.length, 0);
  if (offset !== expectedOffset) return false;
  if (storage.chunks.length >= MAX_UPLOAD_CHUNKS) return false;
  storage.chunks.push({ offset, data: buffer });
  storage.updatedAt = Date.now();
  return true;
}

function assembleUploadBuffer(storage) {
  const chunks = [...storage.chunks].sort((a, b) => a.offset - b.offset);
  let expectedOffset = 0;
  for (const chunk of chunks) {
    if (chunk.offset !== expectedOffset) return null;
    expectedOffset += chunk.data.length;
  }
  if (expectedOffset !== storage.totalSize) return null;
  return Buffer.concat(chunks.map(chunk => chunk.data), storage.totalSize);
}

/**
 * 根据账户ID和socketID查找连接信息
 * @param {string} accountId - 账户ID
 * @param {string} socketId - Socket ID
 * @returns {Object|null} 连接数据对象 { accountId, username, isAdmin, roomName, uid, socketId, connectionId, connection }
 */
function getConnectionByAccountIdAndSocketId(accountId, socketId) {
  // 在userConnections中查找
  const userConn = userConnections.get(accountId);
  if (userConn) {
    const connection = userConn.connections.find(conn => conn.socketId === socketId);
    if (connection) {
      return {
        accountId,
        username: userConn.userInfo.username,
        isAdmin: false,
        roomName: connection.roomName || '',
        uid: connection.uid || '',
        username_current: connection.username || '',
        socketId,
        connectionId: connection.connectionId || '连接',
        connection
      };
    }
  }
  
  return null;
}

/**
 * 设置连接的userInfo和roomName
 * @param {string} socketId - Socket ID
 * @param {Object} data - 要设置的数据 { username, uid, roomName }
 */
function setConnectionUserInfo(socketId, data) {
  const conn = getConnectionBySocketId(socketId);
  if (conn && conn.connection) {
    if (data.username !== undefined) conn.connection.username = data.username;
    if (data.uid !== undefined) conn.connection.uid = data.uid;
    if (data.roomName !== undefined) conn.connection.roomName = data.roomName;
  }
}

/**
 * 检查socket是否存在
 * @param {string} socketId - Socket ID
 * @returns {boolean}
 */
function hasConnection(socketId) {
  return getConnectionBySocketId(socketId) !== null;
}

/**
 * 计算实际连接数
 * @returns {number} 实际连接数
 */
function getTotalConnections() {
  let total = 0;
  
  // 计算用户连接数
  for (const userConnection of userConnections.values()) {
    total += userConnection.connections.length;
  }
  
  // 计算管理员连接数
  for (const adminConnection of adminConnections.values()) {
    total += adminConnection.connections.length;
  }
  
  return total;
}

/**
 * 删除连接
 * @param {string} socketId - Socket ID
 */
function deleteConnection(socketId) {
  // 从userConnections中删除
  for (const [accountId, userConn] of userConnections.entries()) {
    const index = userConn.connections.findIndex(conn => conn.socketId === socketId);
    if (index !== -1) {
      userConn.connections.splice(index, 1);
      if (userConn.connections.length === 0) {
        userConnections.delete(accountId);
      }
      return;
    }
  }
  
  // 从adminConnections中删除
  for (const [accountId, adminConn] of adminConnections.entries()) {
    const index = adminConn.connections.findIndex(conn => conn.socketId === socketId);
    if (index !== -1) {
      adminConn.connections.splice(index, 1);
      if (adminConn.connections.length === 0) {
        adminConnections.delete(accountId);
      }
      return;
    }
  }
}

/**
 * 获取所有连接
 * @returns {Array} 连接数据数组
 */
function getAllConnections() {
  const connections = [];
  
  for (const [accountId, userConn] of userConnections.entries()) {
    for (const conn of userConn.connections) {
      connections.push({
        socketId: conn.socketId,
        accountId,
        username: userConn.userInfo.username,
        isAdmin: false,
        isMobile: Boolean(conn.isMobile),
        roomName: conn.roomName || '',
        uid: conn.uid || '',
        username_current: conn.username || '',
        connectionId: conn.connectionId || '连接'
      });
    }
  }
  
  for (const [accountId, adminConn] of adminConnections.entries()) {
    for (const conn of adminConn.connections) {
      connections.push({
        socketId: conn.socketId,
        accountId,
        username: adminConn.adminInfo.username,
        isAdmin: true,
        roomName: conn.roomName || '',
        uid: '',
        username_current: '',
        connectionId: conn.connectionId || '连接'
      });
    }
  }
  
  return connections;
}

// 确保目录存在
if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });
if (!fs.existsSync(rideRecordsDir)) fs.mkdirSync(rideRecordsDir, { recursive: true });
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(gainRecordsDir)) fs.mkdirSync(gainRecordsDir, { recursive: true });

/**
 * 清理指定目录下超过指定天数的旧文件
 * @param {string} dirPath - 目录路径
 * @param {number} daysToKeep - 保留天数
 * @param {string} [extension='.json'] - 文件扩展名过滤
 */
function cleanupOldRecords(dirPath, daysToKeep, extension = '.json') {
  try {
    if (!fs.existsSync(dirPath)) {
      return;
    }
    
    const files = fs.readdirSync(dirPath).filter(file => file.endsWith(extension));
    const cutoffTime = Date.now() - daysToKeep * 24 * 60 * 60 * 1000;
    
    files.forEach(file => {
      const filePath = path.join(dirPath, file);
      try {
        const stat = fs.statSync(filePath);
        if (stat.mtime.getTime() < cutoffTime) {
          fs.unlinkSync(filePath);
          log(`清理旧记录文件: ${file}`, LOG_TYPES.INFO);
        }
      } catch (error) {
        log(`清理旧记录文件失败: ${file} - ${error.message}`, LOG_TYPES.ERROR);
      }
    });
  } catch (error) {
    log(`清理旧记录失败: ${error.message}`, LOG_TYPES.ERROR);
  }
}

// ==================== 4. 错误处理 ====================
// 自定义错误类
class AppError extends Error {
  constructor(message, type = ErrorType.INTERNAL, statusCode = 500, details = null) {
    super(message);
    this.name = 'AppError';
    this.type = type;
    this.statusCode = statusCode;
    this.details = details;
    this.timestamp = new Date().toISOString();
  }
}

// ==================== 5. 工具函数 ====================
/**
 * 处理错误
 * @param {Error} error - 错误对象
 * @param {string} [context=''] - 错误上下文
 * @returns {Object} 错误信息对象
 * @example
 * // 处理错误
 * handleError(new Error('数据库连接失败'), '数据库操作');
 */
function handleError(error, context = '') {
  const errorInfo = {
    message: error.message || '未知错误',
    type: error.type || ErrorType.INTERNAL,
    statusCode: error.statusCode || 500,
    details: error.details || null,
    context: context,
    stack: error.stack,
    timestamp: new Date().toISOString()
  };

  // 记录错误日志
  log(`错误 [${errorInfo.type}]: ${errorInfo.message} ${context ? `(${context})` : ''}`, LOG_TYPES.ERROR);

  if (error.stack) {
    log(`错误堆栈: ${error.stack}`, LOG_TYPES.ERROR);
  }

  return errorInfo;
}

/**
 * 获取北京时间（UTC+8）
 * @param {Date} [date] - 要转换的日期对象，默认使用当前时间
 * @returns {Date} 北京时间的Date对象
 * @example
 * // 获取当前北京时间
 * const now = getBeijingTime();
 * console.log(now.toLocaleString());
 * 
 * // 转换指定日期为北京时间
 * const recordDate = getBeijingTime(new Date(record.createdAt));
 */
function getBeijingTime(date = new Date()) {
  const utcTime = date.getTime() + date.getTimezoneOffset() * 60000;
  return new Date(utcTime + 8 * 60 * 60 * 1000);
}

/**
 * 日志函数
 * @param {string} message - 日志消息
 * @param {string} [eventType=LOG_TYPES.INFO] - 日志类型
 * @param {Object} [context={}] - 上下文信息对象
 * @example
 * // 记录普通信息日志
 * log('用户登录成功', LOG_TYPES.LOGIN, { username: '张三', uid: '123456' });
 * 
 * // 记录错误日志
 * log('操作失败', LOG_TYPES.ERROR, { error: '权限不足' });
 */
function log(message, eventType = LOG_TYPES.INFO, context = {}) {
  if (eventType === LOG_TYPES.DEBUG && process.env?.MOJANG_DEBUG !== '1') return;
  // 同一瞬间只做一次 UTC+8 换算，避免非东八区主机上时间和文件日期不一致。
  const stamp = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString();
  const dateStr = stamp.slice(0, 10);
  const timeStr = stamp.slice(11, 19);
  const parts = [];
  for (const [label, value] of [
    ['ride', context.rideId], ['room', context.room], ['uid', context.uid],
    ['account', context.accountId], ['socket', context.socketId]
  ]) {
    if (value != null && value !== '') parts.push(`${label}=${String(value).slice(0, 180)}`);
  }
  const suffix = parts.length ? ` [${parts.join(', ')}]` : '';
  const line = `[${timeStr}] [${eventType.toUpperCase()}] ${String(message).slice(0, 2000)}${suffix}`
    .replace(/[\x00-\x1f\x7f\u2028\u2029]+/g, ' ');
  console.log(line);
  enqueueLogWrite(path.join(logDir, dateStr + '.log'), line + '\n');

  // 清理本身也会产生日志，不能从清理失败日志再次触发清理。
  if (!cleaningLogs && logCallCount++ % 100 === 0) {
    cleaningLogs = true;
    try { cleanupOldRecords(logDir, 42, '.log'); }
    finally { cleaningLogs = false; }
  }
}

let logCallCount = 0;
let cleaningLogs = false;
const queuedLogs = [];
let writingLogs = false;
let onLogsDrained = null;

// 多个并发 appendFile 不保证积分流水的先后顺序。按日期合并等待中的日志，串行落盘。
function enqueueLogWrite(file, line) {
  const tail = queuedLogs.at(-1);
  if (tail?.file === file) tail.body += line;
  else queuedLogs.push({ file, body: line });
  if (writingLogs) return;
  writingLogs = true;
  function writeNext() {
    const batch = queuedLogs.shift();
    if (!batch) {
      writingLogs = false;
      const drained = onLogsDrained;
      onLogsDrained = null;
      if (drained) drained();
      return;
    }
    fs.appendFile(batch.file, batch.body, error => {
      if (error) console.error('写入日志文件失败:', error.message);
      writeNext();
    });
  }
  writeNext();
}

/**
 * 生成登录挑战密钥
 * @returns {string} 32 字节随机密钥的十六进制表示
 */
function generateRandomKey() {
  return crypto.randomBytes(32).toString('hex');
}

/**
 * 使用常量时间比较两个十六进制哈希，避免因长度或比较时长泄露信息。
 * @param {string} expectedHash 服务端计算的哈希
 * @param {string} receivedHash 客户端提交的哈希
 * @returns {boolean} 哈希是否一致
 */
function compareLoginHash(expectedHash, receivedHash) {
  if (typeof expectedHash !== 'string' || typeof receivedHash !== 'string' ||
      expectedHash.length !== receivedHash.length || !/^[a-f0-9]+$/i.test(receivedHash)) {
    return false;
  }

  const expectedBuffer = Buffer.from(expectedHash, 'hex');
  const receivedBuffer = Buffer.from(receivedHash, 'hex');
  return expectedBuffer.length === receivedBuffer.length &&
    crypto.timingSafeEqual(expectedBuffer, receivedBuffer);
}

/**
 * 记录一次登录认证失败，并在达到上限后清理挑战密钥。
 * @param {Object} socket Socket.IO 连接
 * @param {Object|null} loginInfo 当前连接的登录挑战
 * @returns {boolean} 是否已达到失败次数上限
 */
function recordLoginFailure(socket, loginInfo) {
  if (!loginInfo) return true;

  loginInfo.failedAttempts = (loginInfo.failedAttempts || 0) + 1;
  if (loginInfo.failedAttempts >= LOGIN_MAX_ATTEMPTS) {
    loginKeys.delete(socket.id);
    // 达到失败上限后断开连接，避免同一连接反复申请新的登录挑战。
    if (socket && socket.connected !== false) {
      setImmediate(() => socket.disconnect());
    }
    return true;
  }
  return false;
}

/**
 * 比较两个版本号
 * @param {string} v1 版本号1
 * @param {string} v2 版本号2
 * @returns {number} -1: v1 < v2, 0: v1 == v2, 1: v1 > v2
 */
function compareVersions(v1, v2) {
  const parts1 = v1.split('.').map(Number);
  const parts2 = v2.split('.').map(Number);
  const len = Math.max(parts1.length, parts2.length);

  for (let i = 0; i < len; i++) {
    const p1 = parts1[i] || 0;
    const p2 = parts2[i] || 0;
    if (p1 < p2) return -1;
    if (p1 > p2) return 1;
  }
  return 0;
}

// ==================== 6. 数据管理函数 ====================
/**
 * 重置数据变更定时器
 * @returns {void}
 * @example
 * // 重置数据变更定时器
 * resetDataChangeTimer();
 */
function resetDataChangeTimer() {
  if (dataChangeTimer) {
    clearTimeout(dataChangeTimer);
  }
  dataChangeTimer = setTimeout(async () => {
    try {
      await saveAllData();
      log('自动保存数据完成', LOG_TYPES.DEBUG);
    } catch (error) {
      handleError(error, 'resetDataChangeTimer');
    }
  }, DATA_CHANGE_DELAY);
}

/**
 * 清理在线数据
 * @returns {Promise<void>}
 * @example
 * // 清理在线数据
 * await cleanupOnlineData();
 */
async function cleanupOnlineData() {
  try {
    // 清理过期的登录挑战
    const now = Date.now();
    for (const [socketId, { timestamp }] of loginKeys.entries()) {
      if (now - timestamp > LOGIN_KEY_TTL) { // 120秒过期
        loginKeys.delete(socketId);
      }
    }

    // 清理空房间
    for (const [roomName, room] of roomUsers.entries()) {
      if (room.users.length === 0) {
        roomUsers.delete(roomName);
      }
    }

    log('清理在线数据完成', LOG_TYPES.CLEANUP);
  } catch (error) {
    handleError(error, 'cleanupOnlineData');
  }
}

/**
 * 处理清理在线数据请求
 * @param {Object} data - 清理数据请求数据
 * @param {Object} socket - Socket.io连接对象
 * @returns {Promise<void>}
 * @example
 * // 处理清理在线数据请求
 * await handleCleanupOnlineData({}, socket);
 */
async function handleCleanupOnlineData(data, socket) {
  // 检查是否已登录且是管理员
  const socketData = getConnectionBySocketId(socket.id);
  if (!socketData || !socketData.isAdmin) {
    socket.emit('message', {
      type: 'error',
      message: '权限不足'
    });
    return;
  }

  await cleanupOnlineData();
  socket.emit('message', {
    type: 'cleanup-success',
    message: '清理在线数据完成'
  });
  log('管理员手动清理在线数据', LOG_TYPES.ADMIN);
}

/**
 * 加载数据
 * @param {string} filePath - 文件路径
 * @param {*} defaultValue - 默认值
 * @returns {Promise<*>} 加载的数据
 * @example
 * // 加载房间数据
 * const rooms = await loadData(ROOMS_FILE, []);
 */
async function loadData(filePath, defaultValue) {
  try {
    if (fs.existsSync(filePath)) {
      const data = fs.readFileSync(filePath, 'utf8');
      return JSON.parse(data);
    }
    return defaultValue;
  } catch (error) {
    handleError(error, 'loadData');
    throw error;
  }
}

/**
 * 保存数据
 * @param {string} filePath - 文件路径
 * @param {*} data - 要保存的数据
 * @returns {Promise<void>}
 * @example
 * // 保存房间数据
 * await saveData(ROOMS_FILE, rooms);
 */
async function saveData(filePath, data) {
  saveDataSync(filePath, data);
}

function saveDataSync(filePath, data) {
  const tempPath = `${filePath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tempPath, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch (_) {
      // 保留原始保存错误
    }
    handleError(error, 'saveData');
    throw error;
  }
}

/**
 * 保存所有数据
 * @returns {Promise<void>}
 * @example
 * // 保存所有数据
 * await saveAllData();
 */
async function saveAllData() {
  try {
    await saveData(ROOMS_FILE, rooms);
    await saveData(USER_ACCOUNTS_FILE, userAccounts);
    flushEntryReceipts();
  } catch (error) {
    handleError(error, 'saveAllData');
    throw error;
  }
}

/**
 * 清理数据
 * @returns {void}
 * @example
 * // 清理数据
 * cleanupData();
 */
function cleanupData() {
  try {
    const now = Date.now();
    for (const [key, storage] of Object.entries(uploadStorage)) {
      if (uploadExpired(storage, now)) {
        resetUploadStorage(key);
        log(`清理过期上传缓存: ${key}`, LOG_TYPES.CLEANUP);
      }
    }

    log('清理数据完成', LOG_TYPES.DEBUG);
  } catch (error) {
    handleError(error, 'cleanupData');
  }
}

/**
 * 初始化数据
 * @returns {Promise<void>}
 * @example
 * // 初始化数据
 * await initData();
 */
async function initData() {
  try {
    // 加载房间数据
    rooms = await loadData(ROOMS_FILE, []);
    // 旧版盗罐房曾允许选择积分或 VIP 模式，统一沿用顺序发车的协议值。
    for (const room of rooms) {
      if (Jar.isJar(room) && ['points', 'vip'].includes(room.mode)) room.mode = 'random';
    }

    // 加载用户账户数据
    userAccounts = await loadData(USER_ACCOUNTS_FILE, {});

    // 加载版本数据
    versions = await loadData(VERSIONS_FILE, DEFAULT_VERSIONS);

    // 加载管理员账号
    adminAccounts = await loadData(ADMIN_ACCOUNTS_FILE, {});

    if (!Array.isArray(rooms) || rooms.some(room => !isRecordMap(room) || typeof room.name !== 'string') ||
        !isRecordMap(userAccounts) || !isRecordMap(versions) ||
        !isRecordMap(adminAccounts) || Object.values(userAccounts).some(a => !isRecordMap(a))) {
      throw new Error('关键数据文件格式无效，已停止启动');
    }

    // 初始化旧数据：确保所有用户有 lastRide 字段
    let lastRideInited = false;
    for (const account of Object.values(userAccounts)) {
      if (account.lastRide !== null && typeof account.lastRide !== 'number') {
        account.lastRide = null;
        lastRideInited = true;
      }
    }
    if (lastRideInited) {
      await saveData(USER_ACCOUNTS_FILE, userAccounts);
      log(`已初始化部分用户账户的 lastRide 字段`, LOG_TYPES.INFO);
    }

    // 确保大澡堂和待机房间存在
    if (!rooms.some(room => room.name === '大澡堂')) {
      rooms.push({ name: '大澡堂', mode: 'points', count: 4 });
    }
    if (!rooms.some(room => room.name === '待机')) {
      rooms.push({ name: '待机', mode: 'none', count: 4 });
    }

    // 确保大澡堂和待机房间的属性正确
    rooms = rooms.map(room => {
      if (room.name === '大澡堂') {
        return { name: room.name, mode: 'points', count: 4 };
      } else if (room.name === '待机') {
        return { name: room.name, mode: 'none', count: 4 };
      } else {
        return room;
      }
    });

    await saveData(ROOMS_FILE, rooms);

    log(`初始化数据完成，加载了 ${rooms.length} 个房间，${Object.keys(userAccounts).length} 个用户账户`, LOG_TYPES.INFO);
  } catch (error) {
    handleError(error, 'initData');
    throw error;
  }
}

// ==================== 7. 用户认证函数 ====================
/**
 * 处理用户登录
 * @param {Object} data - 登录数据
 * @param {string} data.accountId - 账户ID
 * @param {string} data.password - 密码
 * @param {string} [data.key] - 登录密钥
 * @param {boolean} [data.isAdminLogin] - 是否管理员登录
 * @param {Object} socket - Socket.io连接对象
 * @example
 * // 首次登录请求
 * handleUserLogin({ accountId: 'user1', password: '123456' }, socket);
 * 
 * // 第二次登录请求（带密钥）
 * handleUserLogin({ accountId: 'user1', password: 'hashedPassword', key: '123456' }, socket);
 */
function handleUserLogin(data, socket) {
  try {
    const { accountId, password, key, isAdminLogin, version } = data;

    // 验证输入参数
    if (!accountId) {
      throw new AppError('登录参数不完整', ErrorType.VALIDATION, 400, { accountId: !!accountId });
    }

    if (!key) {
      // 验证版本号（仅对非管理员且非移动端用户）
      if (!isAdminLogin && !data.isMobile) {
        const minVersion = '1.8.2';
        if (!version) {
          socket.emit('message', {
            type: 'login-error',
            message: '版本号信息缺失，请前往群文件更新后重试'
          });
          log(`用户 ${accountId} 登录失败: 版本号信息缺失`, LOG_TYPES.LOGIN, { accountId: accountId });
          return;
        }
        if (compareVersions(version, minVersion) < 0) {
          socket.emit('message', {
            type: 'login-error',
            message: `客户端版本过低（当前: ${version}，要求: ${minVersion}），请更新客户端后重试`
          });
          log(`用户 ${accountId} 登录失败: 版本号过低（当前: ${version}，要求: ${minVersion}）`, LOG_TYPES.LOGIN, { accountId: accountId, version: version, minVersion: minVersion });
          return;
        }
      }

      // 首次登录请求，返回随机密钥
      const randomKey = generateRandomKey();
      loginKeys.set(socket.id, {
        accountId: accountId,
        key: randomKey,
        isAdminLogin: isAdminLogin,
        isMobile: data.isMobile === true,
        supportsRidePrecheck: data.supportsRidePrecheck === true,
    jarProtocol: data.jarProtocol === 1,
        connectionName: data.connectionName, // 存储连接名称
        version: version || '未知', // 存储版本号
        timestamp: Date.now(),
        failedAttempts: 0
      });

      socket.emit('message', {
        type: 'login-key',
        key: randomKey
      });
      log(`已向用户 ${accountId} 发送登录挑战，版本号: ${version || '未知'}`, LOG_TYPES.DEBUG, { accountId: accountId, version: version });
    } else {
      // 第二次登录请求，验证哈希密码
      const loginInfo = loginKeys.get(socket.id);
      if (!loginInfo || loginInfo.accountId !== accountId || loginInfo.isAdminLogin !== isAdminLogin) {
        if (loginInfo) loginKeys.delete(socket.id);
        socket.emit('message', {
          type: 'login-error',
          message: '登录请求无效，请重新登录'
        });
        log(`用户 ${accountId} 登录失败: 登录请求无效`, LOG_TYPES.LOGIN, { accountId: accountId, reason: '登录请求无效' });
        return;
      }

      // 密钥必须与当前 socket 申请到的挑战一致，避免跨连接或跨请求复用。
      if (typeof key !== 'string' || key !== loginInfo.key) {
        loginKeys.delete(socket.id);
        socket.emit('message', {
          type: 'login-error',
          message: '登录请求无效，请重新登录'
        });
        log(`用户 ${accountId} 登录失败: 登录密钥不匹配`, LOG_TYPES.LOGIN, { accountId: accountId, reason: '登录密钥不匹配' });
        return;
      }

      // 检查密钥是否过期（120秒）
      if (Date.now() - loginInfo.timestamp > LOGIN_KEY_TTL) {
        socket.emit('message', {
          type: 'login-error',
          message: '登录密钥已过期，请重新登录'
        });
        loginKeys.delete(socket.id);
        log(`用户 ${accountId} 登录失败: 密钥已过期`, LOG_TYPES.LOGIN, { accountId: accountId, reason: '密钥已过期' });
        return;
      }

      if (isAdminLogin) {
        // 管理员登录
        const adminAccount = adminAccounts[accountId];
        if (adminAccount) {
          // 计算存储密码+密钥的哈希
          const storedHash = crypto.createHash('sha256').update(adminAccount.password + loginInfo.key).digest('hex');
          if (compareLoginHash(storedHash, password)) {
            // 更新管理员连接管理
            if (!adminConnections.has(accountId)) {
              adminConnections.set(accountId, {
                adminInfo: {
                  username: adminAccount.username,
                  accountId: accountId
                },
                connections: []
              });
            }
            
            // 安全检查：确保当前socket.id没有被其他管理员账户使用
            for (const [otherAccountId, otherAdminConn] of adminConnections.entries()) {
              if (otherAccountId !== accountId) {
                const existingConnIndex = otherAdminConn.connections.findIndex(conn => conn.socketId === socket.id);
                if (existingConnIndex !== -1) {
                  log(`检测到socket.id ${socket.id} 被管理员账户 ${otherAccountId} 使用，已清理`, LOG_TYPES.WARN);
                  otherAdminConn.connections.splice(existingConnIndex, 1);
                  if (otherAdminConn.connections.length === 0) {
                    adminConnections.delete(otherAccountId);
                  }
                }
              }
            }
            
            adminConnections.get(accountId).connections.push({
              socketId: socket.id,
              roomName: ''
            });

            if (socket.authTimeout) {
              timerManager.clearTimeout(socket.authTimeout);
              socket.authTimeout = null;
            }

            // 计算连接ID（当前连接数）
            const adminConnection = adminConnections.get(accountId);
            const connectionId = adminConnection ? adminConnection.connections.length : 1;

            // 更新最后添加的连接，存储 connectionId
            const connections = adminConnection.connections;
            if (connections.length > 0) {
              connections[connections.length - 1].connectionId = connectionId;
            }

            socket.emit('message', {
              type: 'login-success',
              supportsReportAck: true,
              isAdmin: true,
              accountId: accountId,
              username: adminAccount.username,
              connectionId: connectionId
            });
            loginKeys.delete(socket.id);
            log(`管理员登录成功，连接：${connectionId}`, LOG_TYPES.ADMIN, { accountId, socketId: socket.id });
          } else {
            recordLoginFailure(socket, loginInfo);
            socket.emit('message', {
              type: 'login-error',
              message: '账号或密码错误'
            });
            log(`管理员登录失败: ${accountId}`, LOG_TYPES.ADMIN, { accountId: accountId, reason: '账号或密码错误' });
          }
        } else {
          recordLoginFailure(socket, loginInfo);
          socket.emit('message', {
            type: 'login-error',
            message: '账号或密码错误'
          });
          log(`管理员登录失败: ${accountId}`, LOG_TYPES.ADMIN, { accountId: accountId, reason: '账号不存在' });
        }
      } else {
        // 普通用户登录
        const account = userAccounts[accountId];
        if (account) {
          // 常规密码验证（与之前相同）
          const storedHash = crypto.createHash('sha256').update(account.password + loginInfo.key).digest('hex');
          if (compareLoginHash(storedHash, password)) {
            // 更新用户连接管理
            if (!userConnections.has(accountId)) {
              userConnections.set(accountId, {
                userInfo: {
                  username: account.username,
                  accountId: accountId
                },
                connections: []
              });
            }
            
            // 计算连接ID（支持自定义名称和自动重命名）
            const userConnection = userConnections.get(accountId);
            const userConnectionName = loginInfo.connectionName || undefined;
            const existingNames = userConnection.connections.map(conn => conn.connectionId);
            let connectionId;
            
            if (userConnectionName === undefined || userConnectionName === '') {
              // 未填写自定义名称，使用默认格式：连接1、连接2、连接3
              let counter = 1;
              do {
                connectionId = `连接${counter++}`;
              } while (existingNames.includes(connectionId));
            } else {
              // 用户填写了自定义名称，检查是否有重名
              let baseName = userConnectionName;
              let counter = 1;
              connectionId = baseName;
              
              // 如果名称已存在，自动重命名为 名字2、名字3...
              while (existingNames.includes(connectionId)) {
                connectionId = `${baseName}${counter}`;
                counter++;
              }
            }
            
            // 安全检查：确保当前socket.id没有被其他账户使用
            // 这是防止连接串线的关键检查
            for (const [otherAccountId, otherUserConn] of userConnections.entries()) {
              if (otherAccountId !== accountId) {
                const existingConnIndex = otherUserConn.connections.findIndex(conn => conn.socketId === socket.id);
                if (existingConnIndex !== -1) {
                  log(`检测到socket.id ${socket.id} 被账户 ${otherAccountId} 使用，已清理`, LOG_TYPES.SOCKET);
                  otherUserConn.connections.splice(existingConnIndex, 1);
                  if (otherUserConn.connections.length === 0) {
                    userConnections.delete(otherAccountId);
                  }
                }
              }
            }
            
            userConnections.get(accountId).connections.push({
              socketId: socket.id,
              roomName: '',
              username: account.username,
              uid: '',
              connectionId: connectionId,
              isMobile: loginInfo.isMobile,
      jarProtocol: !loginInfo.isMobile && loginInfo.jarProtocol,
              supportsRidePrecheck: !loginInfo.isMobile && loginInfo.supportsRidePrecheck
            });

            // 重连只同步本机剩余保护，不转移原连接的取消车重排资格。
            if (!loginInfo.isMobile && Number.isFinite(data.rideProtectionMs) && data.rideProtectionMs > 0) {
              RideManager.protectSocket(socket.id, Math.min(data.rideProtectionMs, RIDE_PROTECTION_MS));
            }

            // 初始化账户连接信息

            socket.emit('message', {
              type: 'login-success',
              supportsReportAck: true,
              supportsRideProgress: true,
              isAdmin: false,
              accountId: accountId,
              username: account.username,
              connectionId: connectionId
            });
            loginKeys.delete(socket.id);
            log(`${loginInfo.isMobile ? '移动端' : '桌面端'}登录成功，连接：${connectionId}，版本：${loginInfo.version || '未知'}`,
              LOG_TYPES.LOGIN, { accountId, socketId: socket.id });
          } else {
            recordLoginFailure(socket, loginInfo);
            socket.emit('message', {
              type: 'login-error',
              message: '账号或密码错误'
            });
            log(`用户登录失败: ${accountId}`, LOG_TYPES.ERROR, { accountId: accountId, reason: '账号或密码错误' });
          }
        } else {
          recordLoginFailure(socket, loginInfo);
          socket.emit('message', {
            type: 'login-error',
            message: '账号或密码错误'
          });
          log(`用户登录失败: ${accountId}`, LOG_TYPES.LOGIN, { accountId: accountId, reason: '账号不存在' });
        }
      }
    }
  } catch (error) {
    handleError(error, 'handleUserLogin');
    socket.emit('message', {
      type: 'login-error',
      message: '登录过程中发生错误，请稍后重试'
    });
  }
}

/**
 * 处理管理员登录
 * @param {Object} data - 登录数据
 * @param {string} data.account - 管理员账户
 * @param {string} data.password - 管理员密码
 * @param {Object} socket - Socket.io连接对象
 * @example
 * // 管理员登录
 * handleAdminLogin({ account: 'mno', password: '144466' }, socket);
 */
function handleAdminLogin(data, socket) {
  return handleUserLogin({ ...data, accountId: data.account, isAdminLogin: true }, socket);
}

// ==================== 8. 用户管理函数 ====================
/**
 * 收集用户在线项
 * @param {string} accountId - 账户ID
 * @param {string} [currentSocketId=null] - 当前socket ID
 * @returns {Array} 用户在线项数组
 * @example
 * // 收集用户在线项
 * const onlineItems = collectUserOnlineItems('user1');
 */
function collectUserOnlineItems(accountId, currentSocketId = null) {
  const onlineItems = [];

  // 遍历所有房间
  roomUsers.forEach((room, roomName) => {
    // 查找该账户在房间中的所有用户项
    const userItems = room.users.filter(item => item.accountId === accountId);
    userItems.forEach(item => {
      onlineItems.push({
        accountId: item.accountId,
        username: item.username,
        uid: item.uid,
        room: roomName,
        notHost: item.notHost,
        ...Jar.identity(item),
        memberOnly: item.memberOnly ?? Boolean(item.notHost),
        connectionId: getConnectionByAccountIdAndSocketId(accountId, item.socketId)?.connectionId,
        isCurrentSocket: item.socketId === currentSocketId
      });
    });
  });

  return onlineItems;
}

// 待重排不属于已上线列表。仅向同账号手机提供可撤销的席位，不参与重连恢复。
function mobileRequeueItems(accountId) {
  const pending = [];
  for (const { seat, record, removedUsersCache } of RideManager.launchRecoveries.values()) {
    if (seat.accountId !== accountId) continue;
    const connectionId = getConnectionByAccountIdAndSocketId(accountId, seat.socketId)?.connectionId;
    if (!connectionId) continue;
    for (const item of removedUsersCache) {
      pending.push({ accountId, ...Jar.identity(item.user), connectionId, uid: seat.uid, username: seat.username,
        room: item.originalRoom, cancelledRideId: record.rideId });
    }
  }
  return pending;
}

function notifyRequeueMobiles(accountId) {
  for (const connection of userConnections.get(accountId)?.connections || []) {
    if (!connection.isMobile) continue;
    const target = io.sockets.sockets.get(connection.socketId);
    if (target) handleGetRoomsStatus(target);
  }
}

/**
 * 根据socket ID查找用户
 * @param {string} socketId - Socket ID
 * @returns {Array} 用户数组
 * @example
 * // 根据socket ID查找用户
 * const users = findUsersBySocketId('socket123');
 */
function findUsersBySocketId(socketId) {
  const users = [];

  // 遍历所有房间
  roomUsers.forEach((room, roomName) => {
    // 查找使用该socket的用户
    const userItems = room.users.filter(item => item.socketId === socketId);
    userItems.forEach(item => {
      users.push({
        ...item,
        roomName: roomName
      });
    });
  });

  return users;
}

/**
 * 获取或创建房间
 * @param {string} roomName - 房间名称
 * @returns {Object} 房间对象
 * @example
 * // 获取或创建房间
 * const room = getOrCreateRoom('大澡堂');
 */
function getOrCreateRoom(roomName) {
  if (!roomUsers.has(roomName)) {
    // 查找房间配置
    const roomConfig = rooms.find(room => room.name === roomName);
    const mode = roomConfig ? roomConfig.mode : 'random';
    const count = roomConfig ? roomConfig.count : 4;

    roomUsers.set(roomName, {
      mode: mode,
      count: count,
      users: []
    });
  }
  return roomUsers.get(roomName);
}

/**
 * 添加用户到房间
 * @param {Object} room - 房间对象
 * @param {Object} userItem - 用户项
 * @returns {Object} 更新后的房间对象
 * @example
 * // 添加用户到房间
 * const updatedRoom = addUserToRoom(room, userItem);
 */
function addUserToRoom(room, userItem) {
  room.users.push(userItem);
  return room;
}

/**
 * 初始化房间用户Map
 * @returns {Promise<void>}
 * @example
 * // 初始化房间用户
 * await initRoomUsers();
 */
async function initRoomUsers() {
  // 确保大澡堂和待机房间存在
  if (!rooms.some(room => room.name === '大澡堂')) {
    rooms.push({ name: '大澡堂', mode: 'points', count: 4 });
  }
  if (!rooms.some(room => room.name === '待机')) {
    rooms.push({ name: '待机', mode: 'none', count: 4 });
  }

  // 确保大澡堂和待机房间的属性正确
  rooms = rooms.map(room => {
    if (room.name === '大澡堂') {
      return { name: room.name, mode: 'points', count: 4 };
    } else if (room.name === '待机') {
      return { name: room.name, mode: 'none', count: 4 };
    } else {
      return room;
    }
  });

  await saveData(ROOMS_FILE, rooms);

  // 初始化roomUsers - 从userAccounts加载所有用户的房间权限
  rooms.forEach(room => {
    const roomName = room.name;
    getOrCreateRoom(roomName);
  });

  log(`初始化 roomUsers 完成，共 ${rooms.length} 个房间`, LOG_TYPES.INFO, { rooms: rooms.length });
}

/**
 * 处理用户注册（管理员功能）
 * @param {Object} data - 注册数据
 * @param {string} data.accountId - 账户ID
 * @param {string} data.username - 用户名
 * @param {Object} socket - Socket.io连接对象
 * @returns {Promise<void>}
 * @example
 * // 注册新用户
 * await handleRegisterUser({ accountId: 'user1', username: '张三' }, socket);
 */
async function handleRegisterUser(data, socket) {
  const { accountId, username } = data;

  // 检查是否已登录且是管理员
  const socketData = getConnectionBySocketId(socket.id);
  if (!socketData || !socketData.isAdmin) {
    socket.emit('message', {
      type: 'error',
      message: '权限不足'
    });
    return;
  }

  if (!userAccounts[accountId]) {
    userAccounts[accountId] = {
      username,
      password: '123456', // 默认密码
      isFrozen: false,
      registeredAt: Date.now(),
      safe: false, // 新增：信任状态，默认为false
      rooms: ['大澡堂'], // 默认只有大澡堂权限
      lastRide: null // 从未发车
    };
    await saveData(USER_ACCOUNTS_FILE, userAccounts);
    resetDataChangeTimer();
    socket.emit('message', {
      type: 'register-success',
      accountId: accountId,
      username: username
    });
    log(`注册新用户 ${accountId} (${username})`, LOG_TYPES.INFO, { accountId: accountId, username: username });
  } else {
    socket.emit('message', {
      type: 'register-error',
      message: '账号已存在'
    });
  }
}

// 处理子用户注册
// 子用户相关功能已移除，改为本地预设管理

/**
 * 处理密码修改
 * @param {Object} data - 密码修改数据
 * @param {string} data.oldPassword - 旧密码
 * @param {string} data.newPassword - 新密码
 * @param {Object} socket - Socket.io连接对象
 * @returns {Promise<void>}
 * @example
 * // 修改密码
 * await handleChangePassword({ oldPassword: '123456', newPassword: '654321' }, socket);
 */
async function handleChangePassword(data, socket) {
  const { oldPassword, newPassword } = data;

  if (typeof oldPassword !== 'string' || typeof newPassword !== 'string' ||
      newPassword.length < 6 || newPassword.length > 128) {
    emitSocketError(socket, '密码格式无效');
    return;
  }

  // 检查是否已登录
  const socketData = getConnectionBySocketId(socket.id);
  if (!socketData) {
    socket.emit('message', {
      type: 'error',
      message: '请先登录'
    });
    return;
  }

  const accountId = socketData.accountId;
  const account = userAccounts[accountId];

  if (account.password === oldPassword) {
    account.password = newPassword;
    await saveData(USER_ACCOUNTS_FILE, userAccounts);
    socket.emit('message', {
      type: 'password-change-success',
      message: '密码修改成功'
    });
    log(`用户 ${accountId} 修改密码`, LOG_TYPES.INFO, { accountId: accountId });
  } else {
    socket.emit('message', {
      type: 'password-change-error',
      message: '原密码错误'
    });
  }
}

/**
 * 处理重置密码（管理员功能）
 * @param {Object} data - 重置密码数据
 * @param {string} data.accountId - 要重置密码的账户ID
 * @param {Object} socket - Socket.io连接对象
 * @returns {Promise<void>}
 * @example
 * // 重置用户密码
 * await handleResetPassword({ accountId: 'user1' }, socket);
 */
async function handleResetPassword(data, socket) {
  const { accountId } = data;

  // 检查是否已登录且是管理员
  const socketData = getConnectionBySocketId(socket.id);
  if (!socketData || !socketData.isAdmin) {
    socket.emit('message', {
      type: 'error',
      message: '权限不足'
    });
    return;
  }

  if (userAccounts[accountId]) {
    userAccounts[accountId].password = '123456'; // 重置为默认密码
    await saveData(USER_ACCOUNTS_FILE, userAccounts);
    resetDataChangeTimer();
    socket.emit('message', {
      type: 'reset-password-success',
      accountId: accountId
    });
    log(`管理员重置用户 ${accountId} 的密码`, LOG_TYPES.ADMIN, { accountId: accountId });
  } else {
    socket.emit('message', {
      type: 'error',
      message: '用户不存在'
    });
  }
}

/**
 * 处理冻结/解冻用户（管理员功能）
 * @param {Object} data - 冻结/解冻数据
 * @param {string} data.accountId - 要冻结/解冻的账户ID
 * @param {boolean} data.isFrozen - 目标冻结状态
 * @param {Object} socket - Socket.io连接对象
 * @returns {Promise<void>}
 * @example
 * // 冻结/解冻用户
 * await handleToggleFreezeUser({ accountId: 'user1', isFrozen: false }, socket);
 */
async function handleToggleFreezeUser(data, socket) {
  const { accountId, isFrozen } = data;

  // 检查是否已登录且是管理员
  const socketData = getConnectionBySocketId(socket.id);
  if (!socketData || !socketData.isAdmin) {
    socket.emit('message', {
      type: 'error',
      message: '权限不足'
    });
    return;
  }

  if (typeof isFrozen !== 'boolean') {
    emitSocketError(socket, '请刷新管理页面后再执行冻结或解冻操作');
    return;
  }
  const account = userAccounts[accountId];
  if (!account) {
    emitSocketError(socket, '用户不存在');
    return;
  }

  if (Boolean(account.isFrozen) !== isFrozen) {
    // 先落盘，再发布状态和解冻边界。重复请求不影响解冻后的新计数。
    saveDataSync(USER_ACCOUNTS_FILE, { ...userAccounts, [accountId]: { ...account, isFrozen, autoFreeze: null } });
    account.autoFreeze = null;
    if (isFrozen) {
      account.isFrozen = true;
      offlineFrozenAccount(accountId);
    } else {
      unfreezeAccount(account);
    }
    sendAccountState(accountId);
    log(`${isFrozen ? '冻结' : '解冻'} 用户 ${accountId}`, LOG_TYPES.ADMIN, { accountId, action: isFrozen ? '冻结' : '解冻' });
  }
  socket.emit('message', { type: 'freeze-user-success', accountId, isFrozen });
}

// 按北京时间周一 04:00 划周，不依赖主机时区或服务端是否重启。
function selfUnfreezeInfo(account, now = Date.now()) {
  if (!account.isFrozen || !account.autoFreeze) return null;
  const week = 7 * 86400000;
  const monday = Date.UTC(1970, 0, 4, 20);
  const start = monday + Math.floor((now - monday) / week) * week;
  return {
    ...account.autoFreeze, now, resetAt: start + week,
    available: !(account.lastSelfUnfreeze?.at >= start)
  };
}

function unfreezeAccount(account) {
  account.isFrozen = false;
  account.autoFreeze = null;
  crashFreezeState.set(account, { count: 0, ignoredThrough: crashReportSequence });
}

// 解冻与日志传输分开处理。每次申请只允许发起申请的桌面连接追加本次日志。
const selfUnfreezeUploads = new Map();
const unfreezeRecordId = /^\d{13}-[0-9a-f-]{36}$/;
const unfreezeChunkBytes = 96 * 1024;
const maxUnfreezeBgiBytes = 5 * 1024 * 1024;

function saveUnfreezeRecord(record) {
  fs.mkdirSync(selfUnfreezeDir, { recursive: true });
  saveDataSync(path.join(selfUnfreezeDir, record.id + '.json'), record);
}

function discardUnfreezePart(upload) {
  if (!upload.part) return;
  try { fs.unlinkSync(upload.part.path); } catch (error) {
    if (error.code !== 'ENOENT') handleError(error, '清理解冻日志临时文件');
  }
  upload.total += upload.part.offset;
  upload.part = null;
}

function endUnfreezeUpload(socket, status) {
  const upload = selfUnfreezeUploads.get(socket);
  if (!upload) return;
  selfUnfreezeUploads.delete(socket);
  clearTimeout(upload.timer);
  discardUnfreezePart(upload);
  const { record } = upload;
  record.status = status;
  try { saveUnfreezeRecord(record); } catch (error) {
    handleError(error, '保存解冻日志状态');
    record.status = 'failed';
  }
  log('自助解冻日志 ' + record.id + '，状态=' + record.status + '，已保存 ' + record.files.length + ' 份',
    LOG_TYPES.ADMIN, { accountId: record.accountId });
  return record.status;
}

function armUnfreezeTimeout(socket, upload) {
  clearTimeout(upload.timer);
  upload.timer = setTimeout(() => {
    if (selfUnfreezeUploads.get(socket) === upload) endUnfreezeUpload(socket, 'interrupted');
  }, TRAFFIC_TRANSFER_TIMEOUT);
  upload.timer.unref?.();
}

function applySelfUnfreeze(socket, sender, account, freezeId) {
  const { accountId, connectionId } = sender;
  const info = selfUnfreezeInfo(account);
  if (!info || info.id !== freezeId) return { error: '本次冻结已变化或不支持自助解冻，请刷新账号状态' };
  if (!info.available) return { error: '本周已使用自助解冻，请联系管理员' };

  // 同步提交资格、解冻状态和申请记录，中间不让出事件循环。失败时不占用次数。
  const request = {
    id: info.now + '-' + info.id, at: info.now, accountId, connectionId,
    frozenAt: info.frozenAt, rides: info.rides
  };
  saveDataSync(USER_ACCOUNTS_FILE, { ...userAccounts, [accountId]: {
    ...account, isFrozen: false, autoFreeze: null, lastSelfUnfreeze: request
  } });
  account.lastSelfUnfreeze = request;
  unfreezeAccount(account);
  sendAccountState(accountId);
  log('桌面端自助解冻成功，申请 ' + request.id, LOG_TYPES.ADMIN, { accountId, socketId: socket.id });

  endUnfreezeUpload(socket, 'interrupted');
  const record = { ...request, status: 'uploading', files: [] };
  try { saveUnfreezeRecord(record); } catch (error) {
    // 账号文件已保存本次申请。日志目录不可用不影响放行，管理员仍可看到失败记录。
    handleError(error, '建立解冻日志记录');
    return { ok: true, upload: false };
  }
  const upload = { account, record, total: 0 };
  selfUnfreezeUploads.set(socket, upload);
  armUnfreezeTimeout(socket, upload);
  return { ok: true, upload: true, id: request.id };
}

function validUnfreezeFile(name, size, rides) {
  if (typeof name !== 'string' || name.length > 80) return false;
  const bgi = /^better-genshin-impact(\d{8})(?:_\d{3})*\.log$/i.exec(name);
  if (bgi && size > maxUnfreezeBgiBytes) return false;
  return rides.some(({ createdAt }) => {
    const day = new Date(createdAt).toISOString().slice(0, 10);
    if (!bgi) return name === 'log-' + day + '.txt';
    // BGI 按桌面本地日期分卷，莫酱按 UTC。这里只限定文件范围，不判读日志内容。
    const first = new Date(createdAt - 12 * 3600000).toISOString().slice(0, 10).replace(/-/g, '');
    const last = new Date(createdAt + 14 * 3600000).toISOString().slice(0, 10).replace(/-/g, '');
    return bgi[1] >= first && bgi[1] <= last;
  });
}

function scheduleUnfreezeChunk(scheduler, socket, bytes) {
  return new Promise((resolve, reject) => {
    const jobId = 'self-unfreeze:' + socket.id;
    if (!scheduler.enqueue({ jobId, priority: TRAFFIC_PRIORITY.TEXT, bytes, send: resolve, onError: reject })) {
      reject(new Error('解冻日志传输队列已满'));
    }
    scheduler.close(jobId);
  });
}

async function storeUnfreezeChunk(socket, upload, data) {
  const { name, size, offset, chunk } = data;
  const { record } = upload;
  if (!Buffer.isBuffer(chunk) || !chunk.length || chunk.length > unfreezeChunkBytes ||
      !Number.isSafeInteger(size) || size < 1 || !Number.isSafeInteger(offset) ||
      !validUnfreezeFile(name, size, record.rides)) throw new Error('解冻日志分片无效');
  if (!upload.part) {
    if (offset !== 0 || size + upload.total > MAX_UPLOAD_SIZE || record.files.length >= 256 ||
        record.files.some(file => file.name === name)) throw new Error('解冻日志重复或过大');
    upload.part = { name, size, offset: 0, path: path.join(selfUnfreezeDir, record.id + '.part') };
  }
  const part = upload.part;
  if (part.offset !== offset || part.name !== name || part.size !== size) throw new Error('解冻日志分片不连续');
  await scheduleUnfreezeChunk(ingressScheduler, socket, chunk.length);
  const bytes = data.gzip ? await gunzipLog(chunk, { maxOutputLength: unfreezeChunkBytes }) : chunk;
  if (selfUnfreezeUploads.get(socket) !== upload) return { error: '本次上传已结束' };
  if (bytes.length !== Math.min(size - offset, unfreezeChunkBytes)) throw new Error('解冻日志分片长度不符');
  fs.writeFileSync(part.path, bytes, { flag: offset ? 'a' : 'wx' });
  part.offset += bytes.length;
  if (part.offset === size) {
    // 路径仅使用服务端编号，原始文件名只作展示。完整写入后才出现在下载列表。
    fs.renameSync(part.path, path.join(selfUnfreezeDir, record.id + '-' + record.files.length + '.bin'));
    record.files.push({ name, size });
    upload.total += size;
    upload.part = null;
    saveUnfreezeRecord(record);
  }
  return { ok: true, offset: part.offset };
}

function readUnfreezeRecord(id) {
  if (typeof id !== 'string' || !unfreezeRecordId.test(id)) return null;
  try {
    const record = JSON.parse(fs.readFileSync(path.join(selfUnfreezeDir, id + '.json'), 'utf8'));
    if (record.id !== id || !Array.isArray(record.files)) return null;
    if (record.status === 'uploading' &&
        ![...selfUnfreezeUploads.values()].some(item => item.record.id === id)) record.status = 'interrupted';
    return record;
  } catch (error) {
    if (error.code !== 'ENOENT') handleError(error, '读取解冻记录');
    return null;
  }
}

function listUnfreezeRecords(before) {
  const fallback = new Map();
  for (const { lastSelfUnfreeze } of Object.values(userAccounts)) {
    if (lastSelfUnfreeze) fallback.set(lastSelfUnfreeze.id, lastSelfUnfreeze);
  }
  const ids = new Set(fallback.keys());
  let archives;
  try {
    archives = fs.readdirSync(selfUnfreezeDir);
    for (const file of archives) {
      if (file.endsWith('.json') && unfreezeRecordId.test(file.slice(0, -5))) ids.add(file.slice(0, -5));
    }
  } catch (error) {
    // 日志目录不可用时，仍能从账号文件查看最近一次已放行的申请。
    if (error.code !== 'ENOENT') handleError(error, '读取解冻日志目录');
  }
  const page = [...ids].filter(id => !before || id < before).sort().reverse();
  const records = [];
  for (const id of page.slice(0, 20)) {
    const record = archives && readUnfreezeRecord(id);
    if (record) records.push(record);
    else if (fallback.has(id)) records.push({ ...fallback.get(id), status: 'failed', files: [] });
  }
  return { ok: true, records, next: page.length > 20 ? page[19] : null };
}

async function downloadUnfreezeChunk(socket, { id, index, offset, gzip }) {
  const record = readUnfreezeRecord(id);
  const file = Number.isSafeInteger(index) && record?.files[index];
  if (!file || !Number.isSafeInteger(offset) || offset < 0 || offset >= file.size) {
    return { error: '解冻日志不存在或读取位置无效' };
  }
  const bytes = Buffer.alloc(Math.min(unfreezeChunkBytes, file.size - offset));
  const fd = await fs.promises.open(path.join(selfUnfreezeDir, id + '-' + index + '.bin'), 'r');
  try {
    const result = await fd.read(bytes, 0, bytes.length, offset);
    if (result.bytesRead !== bytes.length) throw new Error('解冻日志读取不完整');
  } finally { await fd.close(); }
  const packed = gzip ? await gzipLog(bytes) : bytes;
  const chunk = packed.length < bytes.length ? packed : bytes;
  await scheduleUnfreezeChunk(egressScheduler, socket, chunk.length);
  return { ok: true, offset, chunk, gzip: chunk !== bytes };
}

async function handleSelfUnfreeze(socket, data) {
  const sender = getConnectionBySocketId(socket.id);
  if (!sender || !socket.connected || !data) return { error: '请先登录' };
  if (sender.isAdmin) {
    if (data.action === 'list') return listUnfreezeRecords(data.before);
    if (data.action === 'download') return downloadUnfreezeChunk(socket, data);
    return { error: '请使用桌面客户端申请' };
  }
  const account = userAccounts[sender.accountId];
  if (!account || sender.connection.isMobile || data.accountId != null && data.accountId !== sender.accountId) {
    return { error: '仅允许桌面端操作本人账号' };
  }
  if (data.action === 'apply') return applySelfUnfreeze(socket, sender, account, data.freezeId);

  const upload = selfUnfreezeUploads.get(socket);
  if (!upload || upload.account !== account || data.id !== upload.record.id) return { error: '本次上传已结束' };
  if (data.action === 'skip') {
    discardUnfreezePart(upload);
    if (data.bgiTooLarge === true) upload.record.bgiTooLarge = true;
    else upload.readFailed = true;
    return { ok: true };
  }
  if (data.action === 'finish') {
    const { record } = upload;
    if (data.bgiTooLarge === true) record.bgiTooLarge = true;
    const incomplete = data.incomplete === true || upload.part || upload.readFailed || record.bgiTooLarge;
    let status = incomplete ? 'partial' : 'complete';
    if (!record.files.length) status = record.bgiTooLarge ? 'skipped' : 'missing';
    if (data.failed || (upload.readFailed && !record.files.length)) status = 'failed';
    return { ok: true, status: endUnfreezeUpload(socket, status) };
  }
  if (data.action !== 'upload') return { error: '不支持的解冻请求' };
  armUnfreezeTimeout(socket, upload);
  try { return await storeUnfreezeChunk(socket, upload, data); }
  catch (error) {
    if (selfUnfreezeUploads.get(socket) === upload) endUnfreezeUpload(socket, 'failed');
    throw error;
  }
}

function handleUnfreezeAllUsers(socket) {
  if (!requireAdmin(socket)) return;

  const frozenAccounts = Object.entries(userAccounts).filter(([, account]) => account.isFrozen);
  if (frozenAccounts.length > 0) {
    const updatedAccounts = { ...userAccounts };
    for (const [accountId, account] of frozenAccounts) {
      updatedAccounts[accountId] = { ...account, isFrozen: false, autoFreeze: null };
    }
    try {
      saveDataSync(USER_ACCOUNTS_FILE, updatedAccounts);
    } catch (_) {
      emitSocketError(socket, '批量解冻失败，请稍后重试', 'unfreeze-all-users');
      return;
    }
    for (const [accountId, account] of frozenAccounts) {
      unfreezeAccount(account);
      sendAccountState(accountId);
    }
  }
  socket.emit('message', { type: 'unfreeze-all-users-success', count: frozenAccounts.length });
  log(`管理员批量解冻 ${frozenAccounts.length} 个用户`, LOG_TYPES.ADMIN);
}

// 冻结后下线该账户在各房间的所有 UID。
function offlineFrozenAccount(accountId) {
  RideManager.stopPendingQueues(seat => seat.accountId === accountId, '账户已冻结');
  for (const [uid, pending] of RideManager.pendingOnlineRequests) {
    if (pending.accountId === accountId) {
      RideManager.pendingOnlineRequests.delete(uid);
    }
  }
  for (const [rideId, ride] of RideManager.activeRides) {
    if (!ride.record.charged && ride.riders.some(seat => seat.accountId === accountId)) {
      RideManager.handleRideCancel(rideId, '参车账户被冻结');
    }
  }
  for (const [roomName, room] of roomUsers) {
    const users = room.users.filter(item => item.accountId === accountId);
    for (const item of users) {
      handleUserOffline({
        type: 'user-offline',
        uid: item.uid,
        room: roomName,
        operatorAccountId: accountId,
        reason: '账户冻结自动下线'
      }, null);
    }
  }
}

/**
 * 处理切换用户信任状态（管理员功能）
 * @param {Object} data - 切换信任状态数据
 * @param {string} data.accountId - 要切换信任状态的账户ID
 * @param {Object} socket - Socket.io连接对象
 * @returns {Promise<void>}
 * @example
 * // 切换用户信任状态
 * await handleToggleSafeUser({ accountId: 'user1' }, socket);
 */
async function handleToggleSafeUser(data, socket) {
  const { accountId } = data;

  // 检查是否已登录且是管理员
  const socketData = getConnectionBySocketId(socket.id);
  if (!socketData || !socketData.isAdmin) {
    socket.emit('message', {
      type: 'error',
      message: '权限不足'
    });
    return;
  }

  if (userAccounts[accountId]) {
    const safe = data.safe;
    if (typeof safe !== 'boolean') return emitSocketError(socket, '请刷新管理页面后设置目标信任状态');
    const account = userAccounts[accountId];
    if (Boolean(account.safe) !== safe) {
      saveDataSync(USER_ACCOUNTS_FILE, { ...userAccounts, [accountId]: { ...account, safe } });
      account.safe = safe;
    }
    socket.emit('message', {
      type: 'safe-user-success',
      accountId: accountId,
      safe: safe
    });
    log(`${safe ? '设为信任' : '取消信任'} 用户 ${accountId}`, LOG_TYPES.ADMIN, { accountId: accountId, action: safe ? '设为信任' : '取消信任' });
  } else {
    socket.emit('message', {
      type: 'error',
      message: '用户不存在'
    });
  }
}

/**
 * 处理删除用户（管理员功能）
 * @param {Object} data - 删除用户数据
 * @param {string} data.accountId - 要删除的账户ID
 * @param {Object} socket - Socket.io连接对象
 * @returns {Promise<void>}
 * @example
 * // 删除用户
 * await handleDeleteUser({ accountId: 'user1' }, socket);
 */
async function handleDeleteUser(data, socket) {
  const { accountId } = data;

  // 检查是否已登录且是管理员
  const socketData = getConnectionBySocketId(socket.id);
  if (!socketData || !socketData.isAdmin) {
    socket.emit('message', {
      type: 'error',
      message: '权限不足'
    });
    return;
  }

  if (userAccounts[accountId]) {
    flushAccountRideWrites(userAccounts[accountId]);
    // 先持久化删除，再取消未结算的车次，避免有席位继续使用已删除的账户。
    const remaining = { ...userAccounts };
    delete remaining[accountId];
    saveDataSync(USER_ACCOUNTS_FILE, remaining);
    delete userAccounts[accountId];
    RideManager.stopPendingQueues(seat => seat.accountId === accountId, '账户已删除');
    for (const [rideId, ride] of RideManager.activeRides) {
      if (ride.riders.some(seat => seat.accountId === accountId)) {
        RideManager.handleRideCancel(rideId, '参车账户已删除');
      }
    }
    // 从所有房间中移除该用户
    roomUsers.forEach((room, roomName) => {
      // roomName 未被使用，保留以提高代码可读性
      room.users = room.users.filter(item => item.accountId !== accountId);
    });

    for (const conn of [...(userConnections.get(accountId)?.connections || [])]) {
      io.sockets.sockets.get(conn.socketId)?.disconnect(true);
    }
    sendRoomsStatusToAll();
    resetDataChangeTimer();
    socket.emit('message', {
      type: 'delete-user-success',
      accountId: accountId
    });
    log(`删除用户 ${accountId}`, LOG_TYPES.ADMIN, { accountId: accountId });
  } else {
    socket.emit('message', {
      type: 'error',
      message: '用户不存在'
    });
  }
}

/**
 * 处理获取用户信息（管理员功能）
 * @param {Object} data - 获取用户信息数据
 * @param {string} data.accountId - 要获取信息的账户ID
 * @param {Object} socket - Socket.io连接对象
 * @example
 * // 获取用户信息
 * handleGetUserInfo({ accountId: 'user1' }, socket);
 */
function handleGetUserInfo(data, socket) {
  const { accountId } = data;

  // 检查是否已登录且是管理员
  const socketData = getConnectionBySocketId(socket.id);
  if (!socketData || !socketData.isAdmin) {
    socket.emit('message', {
      type: 'error',
      message: '权限不足'
    });
    return;
  }

  if (userAccounts[accountId]) {
    const account = userAccounts[accountId];
    socket.emit('message', {
      type: 'user-info',
      data: {
        account: accountId,
        isFrozen: account.isFrozen,
        safe: account.safe || false, // 新增：信任状态，默认为false
        points: account.points || 0,
        rooms: account.rooms || []
      }
    });
  } else {
    socket.emit('message', {
      type: 'user-info',
      data: null
    });
  }
}

/**
 * 处理获取当前用户信息（普通用户功能）
 * @param {Object} data - 数据参数
 * @param {Object} socket - Socket.io连接对象
 * @example
 * // 获取当前用户信息
 * handleGetCurrentUserInfo({}, socket);
 */
function handleGetCurrentUserInfo(data, socket) {
  // 检查是否已登录
  const socketData = getConnectionBySocketId(socket.id);
  if (!socketData) {
    socket.emit('message', {
      type: 'error',
      message: '未登录'
    });
    return;
  }

  const accountId = socketData.accountId;
  if (userAccounts[accountId]) {
    const account = userAccounts[accountId];
    socket.emit('message', {
      type: 'user-info',
      data: {
        account: accountId,
        frozen: account.isFrozen,
        ...(!socketData.connection.isMobile && account.autoFreeze ? { selfUnfreeze: selfUnfreezeInfo(account) } : {}),
        points: account.points || 0,
        rooms: account.rooms || []
      }
    });
  } else {
    socket.emit('message', {
      type: 'user-info',
      data: null
    });
  }
}

// 同一份拒绝原因回给桌面端和发起操作的移动端。
function rejectQueueAction(socket, message) {
  emitSocketError(socket, message);
  return { success: false, executed: false, message };
}

// 处理用户下线（从房间中删除对应项）
function handleUserOffline(data, socket) {
  const uid = typeof data.uid === 'number' ? String(data.uid) : data.uid;
  const roomName = data.room;
  const providedAccountId = data.operatorAccountId;
  const reason = data.reason || '未知原因';

  // 验证必要参数
  if (!uid || !roomName) {
    const missingParams = [];
    if (!uid) missingParams.push('uid');
    if (!roomName) missingParams.push('room');
    
    log(`用户下线失败: 缺少必要参数 ${missingParams.join(', ')}`, LOG_TYPES.ONLINE, { 
      uid: uid || 'undefined', 
      room: roomName || 'undefined',
      missingParams: missingParams 
    });
    
    return rejectQueueAction(socket, `缺少必要参数: ${missingParams.join(', ')}`);
  }

  // 判断是否是服务端自动操作
  const isServerOperation = !socket;

  // 获取当前操作用户的accountId
  const connection = socket && getConnectionBySocketId(socket.id);
  const operatorAccountId = socket ? connection?.accountId : providedAccountId;

  if (!operatorAccountId) {
    log(`操作者未认证`, LOG_TYPES.ONLINE, { reason: '操作者未认证' });
    return rejectQueueAction(socket, '操作者未认证');
  }

  const checking = socket && RideManager.onlineChecks.get(onlineCheckKey(socket.id, uid, roomName));
  if (data.cancelledRideId === undefined && checking) {
    const message = '已撤销本次上线检查';
    checking.cancel(message);
    log(message, LOG_TYPES.ONLINE, { uid, room: roomName, accountId: operatorAccountId });
    socket.emit('message', { type: 'user-offline-success', data: { uid, room: roomName } });
    return { success: true, executed: true, message };
  }

  // 取消重排只影响原车指定房间，迟到的按钮事件不能撤销后续车次。
  const recovery = RideManager.launchRecoveries.get(uid);
  if (data.cancelledRideId !== undefined && (!recovery || data.cancelledRideId !== recovery.record.rideId ||
      recovery.seat.socketId !== socket?.id)) return rejectQueueAction(socket, '本车自动重排已结束');
  if (recovery) {
    if (socket && !connection.isAdmin && recovery.seat.accountId !== operatorAccountId) {
      return rejectQueueAction(socket, '无权下线其他用户的UID');
    }
    if (!recovery.removedUsersCache.some(item => item.originalRoom === roomName)) {
      return rejectQueueAction(socket, '本车没有此房间的自动重排');
    }
    RideManager.finishLaunchRecovery(recovery, '已取消自动上线', roomName);
    return { success: true, executed: true, message: '已取消自动上线' };
  }

  // 入选的席位已从房间队列取出，封存前退车要沿活跃车次处理。
  for (const [rideId, ride] of RideManager.activeRides) {
    const seat = ride.riders.find(rider => rider.uid === uid);
    if (!seat || ride.roomName !== roomName) continue;
    if (socket && !connection.isAdmin && seat.accountId !== operatorAccountId) {
      return rejectQueueAction(socket, '无权下线其他用户的UID');
    }
    if (ride.record.charged) {
      return rejectQueueAction(socket, '车次已发车');
    }
    ride.readyStatus.delete(uid);
    RideManager.pendingOnlineRequests.delete(uid);
    if (seat.socketId && getConnectionBySocketId(seat.socketId)?.uid === uid) {
      setConnectionUserInfo(seat.socketId, { username: seat.username, uid: '', roomName: '' });
    }
    log(`退出发车：${reason}`, LOG_TYPES.ONLINE, { uid, room: roomName, rideId, accountId: seat.accountId });
    RideManager.handleRideCancel(rideId, reason);
    if (socket) socket.emit('message', { type: 'user-offline-success', data: { room: roomName, uid } });
    return { success: true, executed: true, message: '已退出本次发车' };
  }

  // 同一 UID 可以在多个房间排队，迟到的下线只能作用于指定房间。
  const targetRoomName = roomName;
  const targetAccountId = roomUsers.get(roomName)?.users.find(item => item.uid === uid)?.accountId;

  if (!targetAccountId) {
    if (isServerOperation) {
      log(`服务端自动下线失败: 用户 ${uid} 不在房间 ${roomName} 中`, LOG_TYPES.ONLINE, { uid: uid, reason: '用户不在指定房间中' });
    } else {
      log(`用户 ${uid} 不在房间 ${roomName} 中`, LOG_TYPES.ONLINE, { uid: uid, reason: '用户不在指定房间中' });
    }
    return rejectQueueAction(socket, '该用户不在指定房间中');
  }

  // 检查权限：只能下线同一账户的UID，但管理员可以下线任何用户
  let isAdmin = false;
  if (socket) {
    const socketData = getConnectionBySocketId(socket.id);
    if (socketData) {
      // 检查是否是管理员账户
      isAdmin = socketData.isAdmin;
    }
  }

  // 当socket为null时，跳过权限检查（系统自动执行的操作）
  if (socket && !isAdmin && targetAccountId !== operatorAccountId) {
    log(`用户 ${operatorAccountId} 无权下线 ${targetAccountId} 的UID ${uid}`, LOG_TYPES.ONLINE, { operatorAccountId: operatorAccountId, targetAccountId: targetAccountId, uid: uid, reason: '权限不足' });
    return rejectQueueAction(socket, '无权下线其他用户的UID');
  }

  const room = roomUsers.get(targetRoomName);
  const removedUser = room.users.find(item => item.uid === uid);
  room.users = room.users.filter(item => item.uid !== uid);
  log(`已下线：${reason}`, LOG_TYPES.ONLINE, { uid, room: roomName, accountId: targetAccountId, socketId: removedUser.socketId });

  // 只移除本次下线的席位，同一连接可能还在其他房间排队。
  if (removedUser?.socketId) {
    const current = getConnectionBySocketId(removedUser.socketId);
    if (current && current.uid === uid && current.roomName === targetRoomName) {
      const queued = findUsersBySocketId(removedUser.socketId);
      const next = queued.find(user => user.uid === uid) || queued[0];
      setConnectionUserInfo(removedUser.socketId, {
        username: next?.username || current.username,
        uid: next?.uid || '',
        roomName: next?.roomName || ''
      });
    }
  }

  // 发送用户下线事件到房间内的所有其他用户
  const remainingUsers = room.users;
  remainingUsers.forEach(user => {
    if (user.socketId) {
      const userSocket = io.sockets.sockets.get(user.socketId);
      if (userSocket) {
        userSocket.emit('message', {
          type: 'user-left',
          data: {
            room: targetRoomName,
            uid: uid,
            reason: reason
          }
        });
      }
    }
  });

  // 通知操作发起人
  if (socket) {
    socket.emit('message', {
      type: 'user-offline-success',
      data: {
        room: targetRoomName,
        uid: uid
      }
    });
  }

  // 检查房间是否为空，为空则删除房间
  if (room.users.length === 0) {
    roomUsers.delete(targetRoomName);
    log(`房间 ${targetRoomName} 已空，自动删除`, LOG_TYPES.INFO, { room: targetRoomName, reason: '房间为空' });
  }

  // 发送更新后的房间状态给所有客户端
  sendRoomsStatusToAll();

  resetDataChangeTimer();
  return { success: true, executed: true, message: '下线成功' };
}

// 来自桌面的原因仅按约定的编号解释，不把本机目录、原始异常或其他报文写到服务端日志。
const RIDE_PROBLEMS = Object.freeze({
  NO_RIDE: '没有匹配的发车调度，请核对“触发发车 → 启动联机”的游戏名和 UID',
  UID_MISMATCH: '游戏名已匹配，但 UID 与发车调度不一致',
  NAME_MISMATCH: 'UID 已匹配，但游戏名与发车调度不一致',
  BAD_ACTION: '请将发车调度的执行动作设为“启动联机”',
  NO_DRAGON: '请在发车调度中填写一条龙名称',
  NO_SCRIPT: '请在发车调度中选择团购脚本目录',
  NO_BGI: '请在客户端选择 BGI 主目录',
  DIR_MISMATCH: '联机脚本和 BGI 主目录不一致，请检查发车调度',
  BGI_MISSING: '未找到 BetterGI.exe，请检查 BGI 主目录',
  SCRIPT_MISSING: '未找到团购脚本，请检查联机脚本目录或更新团购',
  DRAGON_MISSING: '未找到指定的一条龙，请核对发车调度中的名称',
  DRAGON_INVALID: '一条龙配置无法读取或名称不符，请在 BGI 中核对',
  CONFIG_CHANGED: '发车调度或 BGI 主目录已变更，请重新上线',
  CHECK_FAILED: '无法核对本机发车配置，请检查客户端日志',
  BUSY_RIDE: '本机正在准备其他车次',
  BUSY_CLEANUP: '本机正在清理取消车或等待原联机保护结束',
  BUSY_PLACEHOLDER: '本机仍在占位或等待清场',
  PROTECTED: '本机处于联机保护期',
  IMAGES_READ: '读取发车图片信息失败',
  WRITE_MATCH: '写入匹配信息失败，请检查脚本目录和写入权限',
  NO_SEAT: '找不到已就绪座位',
  IMAGES_WRITE: '保存队员图片失败',
  CLOSE_BGI: '未能确认 BGI 已关闭',
  CLOSE_GAME: '未能确认原神已关闭',
  CLOSE_BOTH: '未能确认 BGI 和原神已关闭',
  BGI_QUERY_TIMEOUT: 'BGI 进程查询超时',
  BGI_QUERY_FAILED: 'BGI 进程查询失败',
  BGI_CLOSE_FAILED: 'BGI 关闭后仍未确认退出',
  BGI_VERIFY_TIMEOUT: 'BGI 退出复核超时',
  BGI_VERIFY_FAILED: 'BGI 退出复核失败',
  GAME_QUERY_TIMEOUT: '原神进程查询超时',
  GAME_QUERY_FAILED: '原神进程查询失败',
  GAME_CLOSE_FAILED: '原神关闭后仍未确认退出',
  GAME_VERIFY_TIMEOUT: '原神退出复核超时',
  GAME_VERIFY_FAILED: '原神退出复核失败',
  BOTH_VERIFY_TIMEOUT: 'BGI 和原神退出复核超时',
  BOTH_VERIFY_FAILED: 'BGI 和原神退出复核失败',
  CLOSE_PENDING: '另有关闭操作尚未结束，本次未启动，请核对本机状态',
  BGI_CHANGED: '关闭期间 BGI 进程已更换，已停止清理，请核对本机状态',
  GAME_CHANGED: '关闭期间原神进程已更换，已停止清理，请核对本机状态',
  DRAGON_START: '联机一条龙启动失败，请检查 BGI 和一条龙配置',
  CLEANUP_FAILED: '取消车进程清理出错'
});

function rideProblem(code) {
  return typeof code === 'string' && Object.hasOwn(RIDE_PROBLEMS, code)
    ? RIDE_PROBLEMS[code] : '客户端未提供具体原因';
}

function notifyRideProblem(seat, room, message, skipSocketId) {
  const owner = getConnectionBySocketId(seat.socketId);
  if (!owner || owner.accountId !== seat.accountId) return;
  for (const connection of userConnections.get(seat.accountId)?.connections || []) {
    if (!connection.isMobile || connection.socketId === skipSocketId) continue;
    io.sockets.sockets.get(connection.socketId)?.emit('message', {
      type: 'ride-error', targetConnectionId: owner.connectionId, uid: seat.uid, room, message
    });
  }
}

function onlineCheckKey(socketId, uid, room) {
  return JSON.stringify([socketId, String(uid), room]);
}

// 桌面、文件、重连和手机请求均在真正入队前请目标桌面检查，待机房不需要发车调度。
async function checkOnlineRide(data, socket, desktop, mobile, roomConfig, previous) {
  const uid = String(data.uid);
  const room = data.room;
  const key = onlineCheckKey(socket.id, uid, room);
  const checks = RideManager.onlineChecks;
  const source = mobile ? getConnectionBySocketId(mobile.id)?.connection : null;
  const account = userAccounts[desktop.accountId];
  const rejected = message => ({ success: false, executed: false, message });
  if (checks.has(key)) return rejectQueueAction(socket, '正在核对该房间的发车调度，请稍候');
  const check = { accountId: desktop.accountId, socketId: socket.id, mobileId: mobile?.id, uid, room };
  checks.set(key, check);
  const reply = new Promise(resolve => {
    check.cancel = reason => {
      check.cancelled = reason;
      checks.delete(key);
      resolve(null);
    };
    if (roomConfig?.mode === 'none') return resolve({ ok: true });
    socket.timeout(6000).emit('ride-precheck', { uid, username: data.username, room, ...Jar.identity(data) },
      (error, answer) => resolve(error ? null : answer));
  }).catch(() => null);
  // 检查并行，入队按同一桌面、同一 UID 的请求顺序。待机不能抢在可当房主的请求之前。
  check.done = Promise.all([previous?.done, reply]);
  const [, response] = await check.done;
  if (checks.get(key) !== check) {
    const reason = check.cancelled || '本次上线检查已撤销';
    if (socket.connected && getConnectionBySocketId(socket.id)?.connection === desktop.connection) {
      socket.emit('message', { type: 'info', message: '上线检查已停止：' + reason });
    }
    return rejected(reason);
  }
  checks.delete(key);
  const current = getConnectionBySocketId(socket.id);
  if (!socket.connected || current?.connection !== desktop.connection ||
      current.accountId !== desktop.accountId || userAccounts[desktop.accountId] !== account ||
      io.sockets.sockets.get(socket.id) !== socket) return rejected('目标电脑连接已变更，请重新选择');
  if (mobile && (!mobile.connected || getConnectionBySocketId(mobile.id)?.connection !== source ||
      resolveMobileTarget(mobile, desktop.connectionId)?.targetSocket !== socket)) return rejected('手机连接已变更');
  if (!rooms.includes(roomConfig) || response?.ok !== true) {
    const reason = !rooms.includes(roomConfig) ? '房间已变更，请重新上线' :
      !response ? '目标电脑未在 6 秒内完成检查，请重试' : rideProblem(response.reasonCode);
    const message = '未上线：' + room + '，' + reason;
    log('上线前检查未通过：' + reason, LOG_TYPES.ONLINE, { accountId: desktop.accountId, uid, room, socketId: socket.id });
    socket.emit('message', { type: 'error', requestType: 'ride-precheck', uid, room, message });
    // 发起操作的手机会收到本次命令结果，避免重复提示。自动上线失败也通知正在查看这台电脑的手机。
    notifyRideProblem(check, room, message, mobile?.id);
    return rejected(message);
  }
  // 磁盘和网络检查期间权限、冻结、冷却、排队状态都可能发生变化，重新走入队判断。
  return handleUserOnline(data, socket, mobile, true);
}

// 处理用户上线（添加到房间）
function handleUserOnline(data, socket, mobile = null, checked = false) {
  const { username, room: roomName, operatorAccountId, notHost } = data;
  const uid = typeof data.uid === 'number' ? String(data.uid) : data.uid;
  const memberOnly = typeof data.memberOnly === 'boolean' ? data.memberOnly : Boolean(notHost);

  // 验证必要参数
  if (!username || !uid || !roomName) {
    const missingParams = [];
    if (!username) missingParams.push('username');
    if (!uid) missingParams.push('uid');
    if (!roomName) missingParams.push('room');
    
    log(`用户上线失败: 缺少必要参数 ${missingParams.join(', ')}`, LOG_TYPES.ONLINE, { 
      username: username || 'undefined', 
      uid: uid || 'undefined', 
      room: roomName || 'undefined',
      missingParams: missingParams 
    });
    
    return rejectQueueAction(socket, `缺少必要参数: ${missingParams.join(', ')}`);
  }

  // 获取socket数据
  const socketData = socket ? getConnectionBySocketId(socket.id) : null;

  // 确定有效的账户ID
  let effectiveAccountId = operatorAccountId;
  if (!effectiveAccountId && socketData) {
    effectiveAccountId = socketData.accountId;
  }

  // 检查用户是否被冻结
  if (effectiveAccountId && userAccounts[effectiveAccountId] && userAccounts[effectiveAccountId].isFrozen) {
    log(`用户 ${username} 上线失败: 账号已被冻结`, LOG_TYPES.ERROR, { username: username, uid: uid, accountId: effectiveAccountId });
    return rejectQueueAction(socket, '账号已被冻结');
  }

  // 如果无法确定账户ID，拒绝上线
  if (!effectiveAccountId || !userAccounts[effectiveAccountId]) {
    log(`用户 ${username} 上线失败: 无法确定账户ID`, LOG_TYPES.ERROR, { username: username, uid: uid });
    return rejectQueueAction(socket, '无法确定账户信息');
  }

  // 检查用户权限：只能为同一账户的UID上线，但管理员可以为任何用户上线
  let isAdmin = false;
  if (socket && socketData) {
    isAdmin = socketData.isAdmin;
  }

  // 当operatorAccountId未传递时，使用当前登录用户的accountId作为默认值
  let effectiveOperatorAccountId = operatorAccountId;
  if (!effectiveOperatorAccountId && socketData) {
    effectiveOperatorAccountId = socketData.accountId;
  }

  // 当socket为null时，跳过权限检查（系统自动执行的操作）
  if (socket && !isAdmin && (!socketData || socketData.accountId !== effectiveOperatorAccountId)) {
    log(`用户 ${socketData ? socketData.accountId : '未知'} 无权为 ${effectiveOperatorAccountId} 的UID ${uid} 上线`, LOG_TYPES.ERROR, { operatorAccountId: effectiveOperatorAccountId, targetAccountId: socketData ? socketData.accountId : '未知', uid: uid, reason: '权限不足' });
    return rejectQueueAction(socket, '无权为其他用户的UID上线');
  }

  // 检查用户是否有房间权限
  if (socket && !isAdmin && socketData) {
    const userAccount = userAccounts[socketData.accountId];
    if (userAccount && userAccount.rooms && !userAccount.rooms.includes(roomName)) {
      log(`用户 ${socketData.accountId} 无权进入房间 ${roomName}`, LOG_TYPES.ERROR, { accountId: socketData.accountId, room: roomName, reason: '房间权限不足' });
      return rejectQueueAction(socket, '无权进入该房间');
    }
  }

  // 检查房间是否存在
  const roomConfig = rooms.find(room => room.name === roomName);
  if (!roomConfig) {
    // 检查用户是否有创建房间的权限（只有管理员可以创建新房间）
    if (socket && !isAdmin) {
      log(`用户 ${socketData ? socketData.accountId : '未知'} 无权创建新房间 ${roomName}`, LOG_TYPES.ONLINE, { accountId: socketData ? socketData.accountId : '未知', room: roomName, reason: '无创建房间权限' });
      return rejectQueueAction(socket, '无权创建新房间');
    }
    log(`房间 ${roomName} 不存在，创建新房间`, LOG_TYPES.INFO, { room: roomName, reason: '房间不存在' });
    getOrCreateRoom(roomName);
  }
  
  // 确保房间在roomUsers中存在
  if (!roomUsers.has(roomName)) {
    getOrCreateRoom(roomName);
  }

  const room = roomUsers.get(roomName);
  const jarReason = Jar.validate({ ...data, uid, socketId: socket?.id, accountId: effectiveOperatorAccountId }, roomConfig);
  if (roomConfig && jarReason) return rejectQueueAction(socket, jarReason);
  if (Jar.occupied(uid, socket?.id)) return rejectQueueAction(socket, '本车盗罐还在运行或等待补报');

  for (const { seats } of placeholderRides.values()) {
    if (seats.some(seat => seat.uid === uid && seat.until > Date.now())) {
      return rejectQueueAction(socket, '该 UID 正在占位，请等待本次占位结束');
    }
  }

  if (RideManager.launchRecoveries.has(uid)) {
    log('上线被拒绝：取消车正在清理或等待原联机保护结束', LOG_TYPES.ONLINE, { uid, room: roomName, accountId: effectiveAccountId });
    return rejectQueueAction(socket, '取消车正在清理或等待联机保护结束，请稍后再试');
  }

  // 检查用户是否正在发车中
  const isInRide = RideManager.isUserInAnyRide(uid);
  
  if (isInRide) {
    const participating = [...RideManager.activeRides.values()].some(ride =>
      ride.riders.some(seat => seat.uid === uid && seat.socketId === socket?.id));
    if (!participating) {
      log('上线被拒绝：该 UID 正在其他连接发车', LOG_TYPES.ONLINE, { uid, room: roomName, accountId: effectiveAccountId });
      return rejectQueueAction(socket, '该用户正在其他连接发车');
    }
    RideManager.cacheOnlineRequest(uid, data, socket);
    const message = '正在发车，上线请求已暂存，若发车成功将丢弃';
    socket.emit('message', { type: 'info', message });
    return { success: true, executed: false, message };
  }

  // 检查用户是否在发车冷却期内（5分钟内不能再次上线）
  const cooldown = RideManager.recentCompletedRides.get(uid);
  const remaining = cooldown?.expires - Date.now();
  if (remaining > 0) {
    const remainingSeconds = Math.ceil(remaining / 1000);
    const context = { uid, room: roomName, accountId: effectiveAccountId, rideId: cooldown.rideId };
    if (socketData && !socketData.isAdmin && !socketData.connection.isMobile &&
        data.rideIdentifier === cooldown.rideId && cooldown.accountId === socketData.accountId && !data.cooldownRetry) {
      const message = `自动上线将在发车冷却结束后重试，剩余 ${remainingSeconds} 秒`;
      log(message, LOG_TYPES.ONLINE, context);
      socket.emit('message', { type: 'online-cooldown', accountId: effectiveAccountId, retryAfterMs: remaining,
        autoOnlineRequestId: Number.isSafeInteger(data.autoOnlineRequestId) ? data.autoOnlineRequestId : undefined,
        data: { username, uid, ...Jar.identity(data), room: roomName, notHost: Boolean(notHost), memberOnly, rideIdentifier: cooldown.rideId } });
      return { success: true, executed: false, message };
    }
    log(`上线被拒绝：发车冷却中，剩余 ${remainingSeconds} 秒`, LOG_TYPES.ONLINE, context);
    return rejectQueueAction(socket, `发车后冷却中，请 ${remainingSeconds} 秒后再试`);
  }
  if (cooldown) RideManager.recentCompletedRides.delete(uid);

  // 同一连接重发相同请求时只补回执，保留排队时间，不重复通知或重置撮合计时器。
  const existing = room.users.find(user => user.uid === uid);
  if (existing) {
    if (socket && existing.socketId === socket.id && existing.accountId === effectiveOperatorAccountId &&
        existing.username === username && existing.hostOnly === Jar.identity(data).hostOnly && existing.notHost === Boolean(notHost) &&
        (existing.memberOnly ?? existing.notHost) === memberOnly) {
      log('重复上线，保留原排队位置', LOG_TYPES.ONLINE, { uid, room: roomName, accountId: effectiveOperatorAccountId, socketId: socket.id });
      socket.emit('message', { type: 'user-online-success', data: { room: roomName, uid, username } });
      // 存储故障耗尽重试后，重复上线可以重新唤醒检查，但不推迟已有检查。
      if (!roomRideCheckTimers.has(roomName)) scheduleRideCheck(roomName);
      return { success: true, executed: true, message: '该连接已在此房间排队' };
    }
    log(`上线冲突：用户 ${uid} 已在房间 ${roomName} 中`, LOG_TYPES.ONLINE, { uid: uid, room: roomName, reason: '用户已在房间中' });
    return rejectQueueAction(socket, '该用户已在房间中');
  }

  // 同一桌面的仅队员请求可以跨房排队，其他连接不能接管已在排队的 UID。
  for (const [rName, r] of roomUsers) {
    const other = r.users.find(user => user.uid === uid);
    if (!other) continue;
    if (!socket || other.socketId !== socket.id || other.accountId !== effectiveOperatorAccountId) {
      log('上线被拒绝：该 UID 已在其他连接排队', LOG_TYPES.ONLINE, { uid, room: roomName, accountId: effectiveOperatorAccountId });
      return rejectQueueAction(socket, '该用户已在其他连接排队');
    }
    if (!notHost) {
      log(`上线被拒绝：该 UID 已在房间 ${rName} 排队`, LOG_TYPES.ONLINE, { uid, room: roomName, accountId: effectiveOperatorAccountId });
      return rejectQueueAction(socket, `该用户已在房间 ${rName} 中`);
    }
  }

  if (!checked && socketData?.connection.supportsRidePrecheck) {
    let previous;
    for (const pending of RideManager.onlineChecks.values()) {
      if (pending.socketId === socket.id && pending.uid === uid) previous = pending;
    }
    if (roomConfig?.mode !== 'none' || previous) {
      return checkOnlineRide(data, socket, socketData, mobile, roomConfig, previous);
    }
  }

  // 添加用户到房间
  room.users.push({
    ...Jar.identity(data),
    username,
    uid,
    accountId: effectiveOperatorAccountId,
    socketId: socket ? socket.id : null,
    joinedAt: Date.now(),
    disconnected: false,
    notHost: Boolean(notHost),
    memberOnly
  });

  // 更新连接中的userInfo
  if (socket) {
    setConnectionUserInfo(socket.id, {
      username: username,
      uid: uid,
      roomName: roomName
    });
  }

  // 发送用户上线事件到房间内的所有其他用户
  room.users.forEach(user => {
    if (user.socketId && user.uid !== uid) {
      const userSocket = io.sockets.sockets.get(user.socketId);
      if (userSocket) {
        userSocket.emit('message', {
          type: 'user-joined',
          data: {
            room: roomName,
            username,
            uid
          }
        });
      }
    }
  });

  // 通知操作发起人
  if (socket) {
    socket.emit('message', {
      type: 'user-online-success',
      data: {
        room: roomName,
        uid,
        username
      }
    });
  }

  const source = data.cooldownRetry ? '冷却重试' : data.rideIdentifier ? '团购自动' : data.type === 'user-online' ? '桌面' : '移动端';
  log(`${source}上线成功：${username}，仅队员=${Boolean(notHost)}，当前人数=${room.users.length}`,
    LOG_TYPES.ONLINE, { room: roomName, uid, accountId: effectiveOperatorAccountId, socketId: socket?.id });

  // 发送更新后的房间状态给所有客户端
  sendRoomsStatusToAll();

  // 检查是否满足发车条件
  log(`检查房间 ${roomName} 的发车条件`, LOG_TYPES.DEBUG, { room: roomName });
  scheduleRideCheck(roomName);

  resetDataChangeTimer();
  return { success: true, executed: true, message: '上线成功' };
}

// 处理子用户注册
// 子用户相关功能已移除，改为本地预设管理

// ==================== 9. 发车管理函数 ====================
function isRecordMap(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readRideDay(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const records = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (!Array.isArray(records) || records.some(r => !r || typeof r.rideId !== 'string')) {
    throw new Error('发车历史格式无效，保留原文件');
  }
  return records;
}

/**
 * 保存发车记录到文件
 * @param {Object} rideRecord - 发车记录对象
 * @example
 * // 保存发车记录
 * const rideRecord = {
 *   rideId: '2024-01-01-大澡堂-1',
 *   roomName: '大澡堂',
 *   riders: [{ username: '张三', uid: '123456' }],
 *   status: 'completed'
 * };
 * saveRideRecord(rideRecord);
 */
function saveRideRecord(rideRecord, patch = null, replay = false) {
  const filePath = path.join(rideRecordsDir, getRideDateString(rideRecord.createdAt) + '.json');
  const records = readRideDay(filePath);
  const index = records.findIndex(record => record.rideId === rideRecord.rideId);
  if (index < 0) records.push({ ...rideRecord, ...patch });
  else {
    // 迟到的发车凭据不能覆盖已经判责的车次。
    if (patch?.status === 'completed' && records[index].status === 'crashed') return;
    // 账户中保留的首证快照只补缺失的账，不能覆盖同车后来已保存的放行、接管和离场。
    if (replay && patch?.jar?.settlement === 'paid' && records[index].jar?.settlement === 'paid') {
      patch = { ...patch, jar: records[index].jar };
    }
    records[index] = patch ? { ...records[index], ...patch } : rideRecord;
  }
  saveDataSync(filePath, records);
  cleanupOldRecords(rideRecordsDir, 42);
}

// 账户和待写入的车次结果同一次原子替换。重启时只补写车次，绝不重放积分。
function flushAccountRideWrites(account) {
  for (const [key, entry] of Object.entries(account.pendingRideWrites || {})) {
    saveRideRecord(entry.ride, entry.patch, true);
    // 车次已结算但占位表未能更新时，保留待补写项，重启后按原车与 UID 精确失效。
    if (entry.replacedSeats && supersedePlaceholderSeats(entry.replacedSeats) && !savePlaceholderRides()) {
      throw new Error('旧占位席位失效标记待补写');
    }
    delete account.pendingRideWrites[key];
  }
  delete account.pendingRideWrites;
}

function commitRidePoints(ride, patch, changes, replacedSeats) {
  const ids = Object.keys(changes);
  if (!ids.length) {
    saveRideRecord(ride, patch);
    Object.assign(ride, patch);
    return;
  }
  const anchor = changes[ids[0]];
  const prior = anchor.pendingRideWrites?.[ride.rideId];
  anchor.pendingRideWrites = { ...anchor.pendingRideWrites, [ride.rideId]: {
    ride: { ...ride, ...patch }, patch: { ...prior?.patch, ...patch },
    replacedSeats: replacedSeats?.length ? replacedSeats : prior?.replacedSeats
  } };
  saveDataSync(USER_ACCOUNTS_FILE, { ...userAccounts, ...changes });
  for (const id of ids) Object.assign(userAccounts[id], changes[id]);
  Object.assign(ride, patch);
  indexRidePoints(ride);
  try {
    flushAccountRideWrites(userAccounts[ids[0]]);
  } catch (error) {
    // 账户已提交，车次文件暂时写不进时也要立即阻止旧席位登记，恢复时只补记录。
    if (replacedSeats?.length) supersedePlaceholderSeats(replacedSeats);
    handleError(error, 'flushAccountRideWrites');
  }
}

function basePointDeltas(riders) {
  const hostId = riders[0].accountId;
  const deltas = Object.create(null);
  // 旧车按原席位还原基础分。入账时再排除已删除或同名重建的账号。
  deltas[hostId] = 0;
  for (const rider of riders) {
    if (rider.accountId === hostId) continue;
    deltas[hostId]--;
    deltas[rider.accountId] = (deltas[rider.accountId] || 0) + 1;
  }
  return deltas;
}

// 账户变动只通知本账户的已认证连接，避免其他设备继续显示旧积分和冻结状态。
function sendAccountState(accountId) {
  const account = userAccounts[accountId];
  if (!account) return;
  const data = { account: accountId, points: account.points || 0, pointSequence: account.pointSequence || 0, frozen: Boolean(account.isFrozen) };
  for (const conn of userConnections.get(accountId)?.connections || []) {
    const info = !conn.isMobile && account.autoFreeze && selfUnfreezeInfo(account);
    io.sockets.sockets.get(conn.socketId)?.emit('message', {
      type: 'account-state', data: info ? { ...data, selfUnfreeze: info } : data
    });
  }
}

// 车次明细随账本和待补写的车次一起提交。按账户对象建索引，同名重建不继承旧流水。
const pointsByAccount = new WeakMap();
const POINT_HISTORY_MS = 42 * 24 * 60 * 60 * 1000;

function applyPointChange(account, kind, change, extra = {}) {
  const before = account.points ?? 0;
  const after = before + change;
  if (!Number.isFinite(before) || !Number.isFinite(after)) throw new Error('积分余额异常，未提交变动');
  account.pointSequence = (account.pointSequence || 0) + 1;
  account.points = after;
  return { serial: account.pointSequence, at: Date.now(), kind, before, after, ...extra };
}

function indexRidePoints(ride) {
  for (const { accountId, ...entry } of ride.pointEntries || []) {
    if (!isOriginalRideAccount(ride, accountId)) continue;
    const account = userAccounts[accountId];
    if (!pointsByAccount.has(account)) pointsByAccount.set(account, new Map());
    pointsByAccount.get(account).set(entry.serial, { ...entry, rideId: ride.rideId });
  }
}

function handleGetMyPointHistory(message, socket) {
  const sender = requireAuthenticated(socket);
  if (!sender) return;
  const account = userAccounts[sender.accountId];
  if (sender.isAdmin || !account || (message.accountId != null && message.accountId !== sender.accountId)) {
    return emitSocketError(socket, '只能查询本人的积分明细');
  }
  const before = message.before;
  if (before != null && (!Number.isSafeInteger(before) || before <= 0)) return emitSocketError(socket, '积分分页参数无效');
  // 旧版调分只保存了数额，无法还原时间和余额，不拼凑流水。
  const entries = [...(pointsByAccount.get(account)?.values() || [])];
  for (const receipt of Object.values(account.pointAdjustments || {})) {
    if (receipt?.kind === 'admin') entries.push(receipt);
  }
  const cutoff = Date.now() - POINT_HISTORY_MS;
  const rows = entries.filter(entry => entry.at >= cutoff && (before == null || entry.serial < before))
    .sort((a, b) => b.serial - a.serial);
  const page = rows.slice(0, 30);
  socket.emit('message', {
    type: 'my-point-history', accountId: sender.accountId, points: account.points ?? 0, pointSequence: account.pointSequence || 0,
    supportsRideDetails: true, data: page, before: before ?? null, nextBefore: rows.length > page.length ? page.at(-1).serial : null
  });
}

function myPointChanges(pointEntries, accountId) {
  return pointEntries.filter(entry => entry.accountId === accountId).map(({ accountId: _, ...entry }) => entry);
}

// 仅从本人可见的流水定位车次。日文件按需读取，不能使用客户端提供的文件路径。
async function handleGetMyPointRide(message, socket) {
  const sender = requireAuthenticated(socket);
  if (!sender) return;
  const accountId = sender.accountId;
  const account = userAccounts[accountId];
  const serial = Number.isSafeInteger(message.serial) ? message.serial : 0;
  const requestId = Number.isSafeInteger(message.requestId) ? message.requestId : 0;
  const respond = data => socket.emit('message', {
    type: 'my-point-ride', accountId, requestId, serial, success: !!data, ...(data ? { data } : {})
  });
  const entry = account && pointsByAccount.get(account)?.get(serial);
  if (sender.isAdmin || !entry?.rideId || serial <= 0 || requestId <= 0 ||
      !(entry.at >= Date.now() - POINT_HISTORY_MS) ||
      (message.accountId != null && message.accountId !== accountId) ||
      (message.rideId != null && message.rideId !== entry.rideId)) return respond();

  const rideId = entry.rideId;
  const current = () => pendingCrashRides.get(rideId)?.ride || rideRecords.find(item => item.rideId === rideId) ||
    Object.values(userAccounts).find(item => Object.hasOwn(item.pendingRideWrites || {}, rideId))?.pendingRideWrites[rideId].ride;
  try {
    let ride = current();
    if (!ride) {
      const date = rideId.slice(0, 10);
      if (!isValidDateString(date)) return respond();
      const rows = JSON.parse(await fs.promises.readFile(path.join(rideRecordsDir, date + '.json'), 'utf8'));
      // 读文件期间可能已判责，优先使用最新状态。
      ride = current() || rows.find(row => row.rideId === rideId);
    }
    if (userAccounts[accountId] !== account || getConnectionBySocketId(socket.id)?.accountId !== accountId) return;
    if (!ride || ride.rideId !== rideId || !isOriginalRideAccount(ride, accountId) ||
        !ride.riders?.some(seat => seat.accountId === accountId) ||
        !ride.pointEntries?.some(item => item.accountId === accountId && item.serial === serial)) return respond();
    const { roomName, createdAt, status, riders, crashReports, pendingCrashReports, crashVerdict } = ride;
    respond({ rideId, roomName, createdAt, status, riders, ...Jar.detail(ride.jar, riders, accountId), crashReports, pendingCrashReports, crashVerdict,
      myPointChanges: myPointChanges(ride.pointEntries, accountId) });
  } catch (error) {
    handleError(error, '读取个人车次详情');
    if (userAccounts[accountId] === account && getConnectionBySocketId(socket.id)?.accountId === accountId) respond();
  }
}

function logPointsChange(accountId, before, after, reason, ride) {
  const seats = ride?.riders.flatMap((rider, index) =>
    rider.accountId === accountId ? [index === 0 ? '房主1' : '队员' + (index + 1)] : []);
  const role = seats?.length ? '席位=' + seats.join('/') + '，' : '';
  log(`积分变动：${role}${reason}，变动前=${before}，变动=${after - before}，变动后=${after}`,
    LOG_TYPES.POINTS, { rideId: ride?.rideId, accountId });
}

function chargeRide(ride, seats = ride.riders) {
  if (ride.charged) return;
  const riders = seats.map(({ accountId, uid, username }) => ({ accountId, uid, username }));
  const basePoints = basePointDeltas(riders);
  const changes = Object.create(null);
  const entries = [];
  const firstMembers = [];
  for (const [id, base] of Object.entries(basePoints)) {
    const account = userAccounts[id];
    const bonus = base > 0 && !firstRideBonusUsers.has(account) ? 1 : 0;
    if (bonus) firstMembers.push(account);
    changes[id] = { ...account, lastRide: Date.now() };
    entries.push(applyPointChange(changes[id], 'ride', base + bonus, { accountId: id, base, bonus }));
  }
  // 后车结算时一并记下被替代的具体席位，恢复时无需依赖旧连接或比较两车的系统时间。
  commitRidePoints(ride, { riders, basePoints, pointEntries: entries, charged: true, status: 'completed' },
    changes, replacedPlaceholderSeats(seats));
  for (const account of firstMembers) firstRideBonusUsers.add(account);
  log(`发车积分已提交: ${ride.rideId}，${riders.length} 席，${entries.length} 个账号`, LOG_TYPES.POINTS, { rideId: ride.rideId });
  for (const { accountId: id, before, base, bonus } of entries) {
    logPointsChange(id, before, changes[id].points, `发车结算，基础=${base}，首程=${bonus}`, ride);
    sendAccountState(id);
  }
}

/**
 * 更新发车记录状态
 * @param {string} rideId - 发车记录ID
 * @param {string} status - 新状态
 * @param {Array} [crashReports=[]] - 炸车报告数组
 * @example
 * // 更新发车记录状态为完成
 * updateRideRecordStatus('2024-01-01-大澡堂-1', 'completed');
 * 
 * // 更新发车记录状态为炸车并添加炸车报告
 * updateRideRecordStatus('2024-01-01-大澡堂-1', 'crashed', [{ crashType: '超时' }]);
 */
function updateRideRecordStatus(rideId, status, crashReports = []) {
  try {
    // 更新内存中的记录
    const rideRecordIndex = rideRecords.findIndex(record => record.rideId === rideId);
    if (rideRecordIndex !== -1) {
      rideRecords[rideRecordIndex].status = status;
      if (crashReports && crashReports.length > 0) {
        rideRecords[rideRecordIndex].crashReports = crashReports;
      }

      // 保存到文件
      saveRideRecord(rideRecords[rideRecordIndex]);
      log(`更新发车记录状态: ${rideId} -> ${status}`, LOG_TYPES.RIDE, { rideId: rideId, status: status });
    } else {
      log(`未找到发车记录: ${rideId}`, LOG_TYPES.RIDE, { rideId: rideId });
    }
  } catch (error) {
    handleError(error, 'updateRideRecordStatus');
  }
}



// 协商并收集发车所需的队员图片。哈希一致时跳过正文传输；旧版客户端或协商失败时回退为请求正文。
async function negotiateRideImages(ride, rideId) {
  if (!ride.memberImages) ride.memberImages = [];
  if (!ride.imageMetadata) ride.imageMetadata = new Map();
  const hostUid = ride.host && ride.host.uid;
  const hostManifestMap = Array.isArray(ride.hostImageManifest)
    ? new Map(ride.hostImageManifest
      .filter(item => item && typeof item.fileName === 'string' && typeof item.sha256 === 'string')
      .map(item => [item.fileName, item.sha256.toLowerCase()]))
    : null;
  const pending = [];

  ride.riders.filter(rider => rider.uid !== hostUid).forEach(rider => {
    const metadata = ride.imageMetadata.get(rider.uid);
    const existing = ride.memberImages.find(image => image.uid === rider.uid);
    if (existing || (ride.imageUnavailable && ride.imageUnavailable.has(rider.uid))) return;
    if (metadata && metadata.hasImage === false) return;
    const sameImage = hostManifestMap && metadata && metadata.fileName && metadata.sha256
      && hostManifestMap.get(metadata.fileName) === String(metadata.sha256).toLowerCase();
    if (sameImage) {
      log(`队员 ${rider.username} (${rider.uid}) 图片哈希一致，跳过传输`, LOG_TYPES.DEBUG, { rideId, uid: rider.uid, fileName: metadata.fileName });
      return;
    }
    const riderSocket = io.sockets.sockets.get(rider.socketId);
    if (riderSocket) {
      riderSocket.emit('message', {
        type: 'ride-image-request',
        rideId,
        uid: rider.uid,
        username: rider.username,
        fileName: metadata && metadata.fileName
      });
      pending.push(rider.uid);
    }
  });

  // 等待正文上传，兼容旧版客户端主动发送 ride-image。超时不阻断发车。
  const deadline = Date.now() + 5000;
  while (pending.length > 0 && Date.now() < deadline) {
    const remaining = pending.filter(uid => !ride.memberImages.some(image => image.uid === uid));
    if (remaining.length === 0) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  const unresolved = pending.filter(uid => !ride.memberImages.some(image => image.uid === uid));
  if (unresolved.length > 0) {
    log(`部分队员图片未在协商期限内上传: ${unresolved.join(', ')}`, LOG_TYPES.RIDE, { rideId, unresolved });
  }
}

function completeStartedRide(rideId, ride) {
  if (RideManager.activeRides.get(rideId) !== ride || ride.startedSeats.size !== ride.riders.length) return;
  if (!rooms.some(room => room.name === ride.roomName) ||
      ride.riders.some(seat => !userAccounts[seat.accountId] || userAccounts[seat.accountId].isFrozen)) {
    return RideManager.handleRideCancel(rideId, '结算前席位已失效');
  }
  try {
    if (ride.record.rideInfo?.roomType === 'jar') Jar.start(ride);
    else chargeRide(ride.record, ride.riders);
  } catch (error) {
    handleError(error, 'chargeRide');
    RideManager.handleRideCancel(rideId, '发车结算失败');
    return;
  }
  RideManager.handleRideSuccess(rideId);
}

async function prepareRideLaunch(rideId, ride) {
  ride.status = 'preparing_images';
  ride.imageNegotiationStarted = true;
  timerManager.clearTimeout(ride.timeoutId);
  ride.timeoutId = timerManager.setTimeout(() => {
    if (RideManager.activeRides.get(rideId) === ride) RideManager.handleRideCancel(rideId, '等待启动确认超时');
  }, 90000);
  try {
    await negotiateRideImages(ride, rideId);
    if (RideManager.activeRides.get(rideId) !== ride) return;
    const hostSocket = io.sockets.sockets.get(ride.host.socketId);
    if (!hostSocket) return RideManager.handleRideCancel(rideId, '房主连接已断开');
    if (ride.memberImages.length) {
      hostSocket.emit('message', { type: 'ride-images', rideId, images: ride.memberImages.slice(0, ride.riders.length - 1) });
    }
    await new Promise(resolve => timerManager.setTimeout(resolve, 2000));
    if (RideManager.activeRides.get(rideId) !== ride) return;
    const targets = ride.riders.map(seat => io.sockets.sockets.get(seat.socketId));
    if (!rooms.some(room => room.name === ride.roomName) || targets.some(socket => !socket) ||
        ride.riders.some(seat => !userAccounts[seat.accountId] || userAccounts[seat.accountId].isFrozen)) {
      return RideManager.handleRideCancel(rideId, '发车前席位已失效');
    }
    ride.status = 'waiting_for_launch';
    ride.protectedUntil = Date.now() + RIDE_PROTECTION_MS;
    for (const [index, seat] of ride.riders.entries()) {
      const requireLaunchAck = ride.launchAckSeats.has(seat.uid);
      targets[index].emit('message', { type: 'ride-message-2', rideId, seatUid: seat.uid,
        requireLaunchAck, cancelCleanup: ride.cleanupSeats.has(seat.uid), rideInfo: ride.record.rideInfo });
      // 旧版无启动回执。新版等待回执期间如其他席失败，已收到指令的桌面也可能已经启动。
      RideManager.protectSocket(seat.socketId);
      if (!requireLaunchAck) {
        ride.startedSeats.add(seat.uid);
        log(`席位 ${index + 1} 旧版无需启动回执`, LOG_TYPES.RIDE, { rideId, uid: seat.uid, accountId: seat.accountId });
      }
    }
    completeStartedRide(rideId, ride);
  } catch (error) {
    handleError(error, 'prepareRideLaunch');
    if (RideManager.activeRides.get(rideId) === ride) RideManager.handleRideCancel(rideId, '发车准备失败');
  }
}

// 处理接收信息
async function handleReceivedMessage(socket, message) {
  try {
    // 只在业务处理处记录结果，避免轮询、分片、认证和未校验的报文污染日志。
    if (typeof message?.type === 'string' && message.type) {
      log(`收到请求：${message.type}`, LOG_TYPES.DEBUG, { socketId: socket.id });
      switch (message.type) {
        case 'login':
          handleUserLogin(message, socket);
          break;
        case 'admin-login':
          handleAdminLogin(message, socket);
          break;
        case 'jar':
          Jar.request(socket, message);
          break;
        case 'user-online':
          await handleUserOnline(message, socket);
          break;
        case 'user-offline':
          handleUserOffline({ ...message, reason: '用户手动下线' }, socket);
          break;
        case 'get-current-user-info':
          handleGetCurrentUserInfo(message, socket);
          break;
        case 'get-rooms-status':
          handleGetRoomsStatus(socket);
          break;
        case 'get-online-users':
          if (message.data && message.data.targetConnectionId) {
            handleGetOnlineUsersForTarget(message, socket);
          } else {
            handleGetOnlineUsers(socket);
          }
          break;
        case 'get-points-ranking':
          handleGetPointsRanking(socket);
          break;
        case 'get-my-point-history':
          handleGetMyPointHistory(message, socket);
          break;
        case 'get-my-point-ride':
          await handleGetMyPointRide(message, socket);
          break;
        case 'get-my-ride-records':
          handleGetMyRideRecords(message, socket);
          break;
        case 'edit-user-points':
          await handleEditUserPoints(message, socket);
          break;
        case 'check-version':
          handleCheckVersion(socket);
          break;
        case 'ride-ready': {
          // 处理发车准备状态
          const { rideId, ready, uid, imageMeta, imageManifest } = message;
          const riderConnection = requireAuthenticated(socket);
          if (!riderConnection || riderConnection.isAdmin || typeof uid !== 'string' || typeof ready !== 'boolean') {
            emitSocketError(socket, '发车准备请求无效');
            break;
          }
          const ride = RideManager.activeRides.get(rideId);
          if (ride) {
            // 找到房主
            let host = ride.riders.find(rider => rider.uid === ride.host.uid);
            
            // 检查用户是否在发车列表中
            let rider = null;
            if (uid) {
              // 通过uid找到对应的骑手
              rider = ride.riders.find(r => r.uid === uid);
            }
            if (rider && rider.accountId === riderConnection.accountId && rider.socketId === socket.id &&
                ride.status === RideManager.STATUS.WAITING_FOR_READY) {
              if (ride.readyStatus?.has(uid)) {
                log('忽略重复就绪回执', LOG_TYPES.DEBUG, { rideId, uid });
                break;
              }
              if (message.supportsLaunchAck === true) ride.launchAckSeats.add(uid);
              if (ride.launchAckSeats.has(uid) && typeof message.placeholderKey === 'string' &&
                  /^[a-f0-9-]{36}$/i.test(message.placeholderKey)) {
                ride.placeholderKeys ??= new Map();
                ride.placeholderKeys.set(uid, message.placeholderKey);
              }
            if (ride.record.rideInfo?.roomType === 'jar' && ready && !ride.placeholderKeys?.has(uid)) {
              RideManager.handleRideCancel(rideId, '请更新盗罐客户端');
              break;
            }
              if (message.supportsCancelCleanup === true && ride.launchAckSeats.has(uid)) ride.cleanupSeats.add(uid);
              if (!ride.readyStatus) {
                ride.readyStatus = new Map();
              }
              ride.readyStatus.set(rider.uid, ready);
              if (imageMeta && typeof imageMeta === 'object') {
                ride.imageMetadata.set(rider.uid, {
                  hasImage: imageMeta.hasImage !== false,
                  fileName: typeof imageMeta.fileName === 'string' && imageMeta.fileName.length <= 128 && !/[\\/]/.test(imageMeta.fileName) && !imageMeta.fileName.includes('..') ? imageMeta.fileName : undefined,
                  fileSize: Number.isFinite(imageMeta.fileSize) ? imageMeta.fileSize : undefined,
                  sha256: typeof imageMeta.sha256 === 'string' ? imageMeta.sha256.toLowerCase() : undefined
                });
              }
              if (rider.uid === ride.host.uid && Array.isArray(imageManifest)) {
                ride.hostImageManifest = imageManifest.map(item => ({
                  fileName: item && typeof item.fileName === 'string' && item.fileName.length <= 128 && !/[\\/]/.test(item.fileName) && !item.fileName.includes('..') ? item.fileName : '',
                  fileSize: item && Number.isFinite(item.fileSize) ? item.fileSize : undefined,
                  sha256: item && typeof item.sha256 === 'string' ? item.sha256.toLowerCase() : ''
                })).filter(item => item.fileName && item.sha256);
              }

              const result = ready ? '就绪' : '未就绪，原因：' + rideProblem(message.reasonCode);
              if (!ready) notifyRideProblem(rider, ride.roomName, '车次 ' + rideId + ' 未自动重排，' + result);
              log(`发车准备：${ride.riders.indexOf(rider) + 1}号 ${rider.username} ${result}`,
                LOG_TYPES.RIDE, { uid, accountId: rider.accountId, rideId, room: ride.roomName });

              // 检查是否所有用户都已回复
              if (ride.readyStatus.size === ride.riders.length && !ride.imageNegotiationStarted) {
                if (!host || ride.riders.some(seat => !ride.readyStatus.get(seat.uid))) {
                  RideManager.handleRideCancel(rideId, '房主或队员未就绪');
                  break;
                }
                await prepareRideLaunch(rideId, ride);
              }
            } else {
              log(`收到未在发车列表中的用户的准备状态，rideId: ${rideId}`, LOG_TYPES.ERROR, { rideId: rideId, uid: uid });
            }
          } else {
            log(`收到不存在的发车ID的准备状态: ${rideId}`, LOG_TYPES.RIDE, { rideId: rideId, uid: uid });
          }
          break;
        }
        case 'placeholder-ready':
        case 'placeholder-release':
        case 'placeholder-finished':
          handlePlaceholder(socket, message);
          break;
        case 'ride-cleaned':
          RideManager.confirmLaunchCleanup(socket, message);
          break;
        case 'ride-started': {
          const { rideId, uid, success } = message;
          const ride = RideManager.activeRides.get(rideId);
          const sender = requireAuthenticated(socket);
          if (!ride || !sender || sender.isAdmin || ride.status !== 'waiting_for_launch' ||
              typeof success !== 'boolean' || !ride.launchAckSeats.has(uid) || ride.startedSeats.has(uid)) break;
          const seat = ride.riders.find(r => r.uid === uid);
          if (!seat || seat.accountId !== sender.accountId || seat.socketId !== socket.id) break;
          const position = ride.riders.indexOf(seat) + 1;
          recordDesktopStep(rideId, uid, false, success, message.reasonCode);
          const result = success ? '成功' : '失败，原因：' + rideProblem(message.reasonCode);
          log(`席位 ${position} 启动${result}`, LOG_TYPES.RIDE, { rideId, uid, accountId: seat.accountId });
          if (!success) {
            notifyRideProblem(seat, ride.roomName, '车次 ' + rideId + ' 启动' + result);
            if (!ride.cleanupSeats.has(uid)) RideManager.clearProtection(socket.id);
            RideManager.handleRideCancel(rideId, `${position}号席位启动失败`);
          } else {
            RideManager.protectSocket(socket.id);
            ride.startedSeats.add(uid);
            completeStartedRide(rideId, ride);
          }
          break;
        }
        case 'ride-image': {
          // 处理队员发送的图片
          const { rideId: imageRideId, username, uid, imageData, fileName, hasImage, sha256 } = message;
          const imageSender = requireAuthenticated(socket);
          if (!imageSender || imageSender.isAdmin || typeof uid !== 'string') {
            emitSocketError(socket, '图片上报请求无效');
            break;
          }
          const imageRide = RideManager.activeRides.get(imageRideId);
          if (imageRide) {
            const imageRider = imageRide.riders.find(r => r.uid === uid && r.accountId === imageSender.accountId && r.socketId === socket.id);
            if (!imageRider) {
              emitSocketError(socket, '无权提交该发车的图片');
              break;
            }
            if (hasImage === false) {
              // 队员没有图片
              if (!imageRide.imageUnavailable) imageRide.imageUnavailable = new Set();
              imageRide.imageUnavailable.add(uid);
              log(`队员 ${username} (${uid}) 没有图片`, LOG_TYPES.RIDE, { username: username, uid: uid, rideId: imageRideId });
            } else if (imageData && fileName && fileName.length <= 128 && !fileName.includes('..') && imageData.length <= 10 * 1024 * 1024) {
              // 队员有图片，保存到发车信息中
              if (!imageRide.memberImages) {
                imageRide.memberImages = [];
              }
              const imageRecord = {
                username: username,
                uid: uid,
                imageData: imageData,
                fileName: fileName,
                sha256: typeof sha256 === 'string' ? sha256.toLowerCase() : undefined
              };
              const existingIndex = imageRide.memberImages.findIndex(image => image.uid === uid);
              if (existingIndex >= 0) imageRide.memberImages[existingIndex] = imageRecord;
              else imageRide.memberImages.push(imageRecord);
              log(`收到队员 ${username} (${uid}) 的图片: ${fileName}`, LOG_TYPES.RIDE, { username: username, uid: uid, rideId: imageRideId, fileName: fileName });
            }
          } else {
            log(`收到不存在的发车ID的图片: ${imageRideId}`, LOG_TYPES.RIDE, { rideId: imageRideId });
          }
          break;
        }
        case 'change-password':
          await handleChangePassword(message, socket);
          break;
        case 'get-available-rooms':
          // 检查是否已登录
          const socketData = getConnectionBySocketId(socket.id);
          if (!socketData) {
            socket.emit('message', {
              type: 'error',
              message: '请先登录'
            });
            return;
          }

          // 根据当前登录的账号获取可用房间
          const accountId = socketData.accountId;
          const account = userAccounts[accountId];
          const availableRooms = account ? account.rooms : ['大澡堂'];
          socket.emit('message', {
            type: 'available-rooms',
            data: availableRooms
          });
          log(`发送可用房间列表给用户 ${accountId}`, LOG_TYPES.DEBUG, { accountId: accountId });
          break;
        // 管理员相关事件
        case 'get-server-control':
          if (requireAdmin(socket)) sendServerControlStatus(socket, 'get-server-control');
          break;
        case 'set-group-purchasing-frozen':
          handleSetGroupPurchasingFrozen(message, socket);
          break;
        case 'register-user':
          await handleRegisterUser(message, socket);
          break;
        case 'reset-password':
          await handleResetPassword(message, socket);
          break;
        case 'toggle-freeze-user':
          await handleToggleFreezeUser(message, socket);
          break;
        case 'unfreeze-all-users':
          handleUnfreezeAllUsers(socket);
          break;
        case 'restart-server':
          handleRestartServer(socket);
          break;
        case 'toggle-safe-user':
          await handleToggleSafeUser(message, socket);
          break;
        case 'delete-user':
          await handleDeleteUser(message, socket);
          break;
        case 'get-all-accounts':
          handleGetAllAccounts(socket);
          break;
        case 'get-user-info':
          handleGetUserInfo(message, socket);
          break;
        case 'update-room-permission':
          await handleUpdateRoomPermission(message, socket);
          break;
        case 'cleanup-online-data':
          await handleCleanupOnlineData(message, socket);
          break;
        // 房间相关事件
        case 'get-all-rooms':
          handleGetAllRooms(socket);
          break;
        case 'create-room':
          await handleCreateRoom(message, socket);
          break;
        case 'delete-room':
          await handleDeleteRoom(message, socket);
          break;
        case 'edit-room-name':
          await handleEditRoomName(message, socket);
          break;
        case 'edit-room-properties':
          await handleEditRoomProperties(message, socket);
          break;
        case 'get-room-users':
          handleGetRoomUsers(message, socket);
          break;
        case 'toggle-user-status':
          handleToggleUserStatus(message, socket);
          break;
        case 'force-jar-ride':
          await handleForceJarRide(message, socket);
          break;
        case 'move-user':
          await handleMoveUser(message, socket);
          break;
        case 'get-log-files':
          handleGetLogFiles(socket);
          break;
        case 'get-log-file-content':
          await handleGetLogFileContent(message, socket);
          break;
        case 'download-log-file':
          await handleDownloadLogFile(message, socket);
          break;
        case 'report-ride-progress':
          handleRideProgress(message, socket);
          break;
        case 'get-ride-progress':
          handleGetRideProgress(message, socket);
          break;
        case 'report-crash':
          handleReportCrash(message, socket);
          break;
        case 'report-gain':
          handleReportGain(message, socket);
          break;
        case 'custom-message': {
          const sender = requireAuthenticated(socket);
          if (!sender || sender.isAdmin || sender.connection.isMobile) break;
          if (typeof message.content !== 'string' || !message.content.trim() || message.content.length > 4096) {
            emitSocketError(socket, '文件指令消息为空或过长');
            break;
          }
          // AutoMojang 的发送目标是本服务端，不向其他连接广播或记录用户原文。
          log('收到文件指令消息，长度 ' + message.content.length + ' 字符', LOG_TYPES.INFO, { accountId: sender.accountId });
          socket.emit('message', { type: 'info', message: '服务端已收到文件指令消息' });
          break;
        }
        case 'get-ride-records':
          await handleGetRideRecords(message, socket);
          break;
        case 'get-gain-records':
          await handleGetGainRecords(message, socket);
          break;
        case 'get-user-connections-for-mobile':
          handleGetUserConnectionsForMobile(socket);
          break;
        case 'schedules-list':
          // 转发调度列表给移动端
          if (message.targetSocketId) {
            const senderData = getConnectionBySocketId(socket.id);
            const mobileData = getConnectionBySocketId(message.targetSocketId);
            const mobileSocket = io.sockets.sockets.get(message.targetSocketId);
            const schedules = message.data?.schedules;
            if (senderData && !senderData.isAdmin && !senderData.connection?.isMobile &&
                mobileData && !mobileData.isAdmin && mobileData.connection?.isMobile &&
                senderData.accountId === mobileData.accountId && mobileSocket && Array.isArray(schedules)) {
              const requestId = message.requestId ?? message.data?.requestId;
              const matching = requestId === undefined
                ? [...remoteCommandTimers.values()].filter(item => item.command === 'get-schedules' &&
                    item.mobileSocketId === message.targetSocketId && item.desktopSocketId === socket.id)
                : [getRemoteCommand(message.targetSocketId, requestId, socket.id)];
              const pending = matching.length === 1 && matching[0];
              if (!pending || pending.command !== 'get-schedules') break;
              clearRemoteCommand(message.targetSocketId, pending.requestId, socket.id);
              mobileSocket.emit('message', {
                type: 'schedules-list',
                data: { sourceConnectionId: pending.sourceConnectionId, requestId: pending.requestId, schedules: schedules.slice(0, 500) }
              });
            } else {
              log(`拒绝无效的调度列表回传: socket=${socket.id}, target=${message.targetSocketId}`, LOG_TYPES.WARN);
            }
          }
          break;
        case 'mobile-command':
          await handleMobileCommand(message, socket);
          break;
        case 'mobile-command-data':
          handleMobileCommandData(message, socket);
          break;
        case 'mobile-command-execution-result':
          handleMobileCommandExecutionResult(message, socket);
          break;
        case 'get-versions':
          handleGetVersions(socket);
          break;
        case 'update-versions':
          await handleUpdateVersions(message, socket);
          break;
        case 'upload-client-package':
          await handleUploadClientPackage(message, socket);
          break;
        case 'upload-group-purchasing-package':
          await handleUploadGroupPurchasingPackage(message, socket);
          break;
        default:
          log(`未知消息类型: ${message.type}`, LOG_TYPES.ERROR, { messageType: message.type });
          break;
      }
    } else {
      log('收到无类型的消息', LOG_TYPES.SOCKET, { socketId: socket.id });
    }
  } catch (error) {
    handleError(error, `handleReceivedMessage - message type: ${message?.type || 'unknown'}`);

    // 向客户端发送错误响应
    if (socket && socket.connected) {
      socket.emit('message', {
        type: 'error',
        message: '服务器处理消息时发生错误，请稍后重试'
      });
    }
  }
}

// ==================== 10. 房间管理函数 ====================
/**
 * 处理创建房间
 * @param {Object} data - 创建房间数据
 * @param {string} data.roomName - 房间名称
 * @param {string} data.roomMode - 房间模式
 * @param {number} data.roomCount - 发车人数
 * @param {Object} socket - Socket.io连接对象
 * @returns {Promise<void>}
 * @example
 * // 处理创建房间
 * await handleCreateRoom({ roomName: '新房间', roomMode: 'random', roomCount: 4 }, socket);
 */
async function handleCreateRoom(data, socket) {
  // 检查是否已登录且是管理员
  const socketData = getConnectionBySocketId(socket.id);
  if (!socketData || !socketData.isAdmin) {
    socket.emit('message', {
      type: 'error',
      message: '权限不足'
    });
    return;
  }

  const { roomName, roomMode = 'random', roomCount = 4 } = data; // 'random' 表示顺序发车
  
  if (!isValidRoomName(roomName)) {
    socket.emit('message', {
      type: 'error',
      message: '房间名称不能为空'
    });
    return;
  }
  
  if (rooms.some(room => room.name === roomName)) {
    socket.emit('message', {
      type: 'error',
      message: '房间已存在'
    });
    return;
  }
  
  if (!['random', 'points', 'vip', 'none'].includes(roomMode)) {
    emitSocketError(socket, '房间模式无效');
    return;
  }
  const normalizedRoomCount = Number(roomCount);
  if (!Number.isInteger(normalizedRoomCount) || normalizedRoomCount < 1 || normalizedRoomCount > 20) {
    emitSocketError(socket, '发车人数必须为1到20之间的整数');
    return;
  }

  // 创建新房间对象
  if (data.roomType === 'jar' && (normalizedRoomCount !== 4 || roomMode === 'none'))
    return emitSocketError(socket, '盗罐房间必须为四人发车');
  const newRoom = {
    ...(data.roomType === 'jar' ? { type: 'jar' } : {}),
    name: roomName,
    mode: data.roomType === 'jar' ? 'random' : roomMode,
    count: normalizedRoomCount
  };
  
  rooms.push(newRoom);
  await saveData(ROOMS_FILE, rooms);
  resetDataChangeTimer();
  
  socket.emit('message', {
    type: 'room-created',
    message: '房间创建成功'
  });
  log(`创建新房间: ${roomName}, 发车模式: ${newRoom.mode}, 发车人数: ${roomCount}`, LOG_TYPES.ADMIN);
  
  // 发送更新后的房间状态给所有客户端
  sendRoomsStatusToAll();
}

/**
 * 处理删除房间
 * @param {Object} data - 删除房间数据
 * @param {string} data.roomName - 房间名称
 * @param {Object} socket - Socket.io连接对象
 * @returns {Promise<void>}
 * @example
 * // 处理删除房间
 * await handleDeleteRoom({ roomName: '旧房间' }, socket);
 */
async function handleDeleteRoom(data, socket) {
  // 检查是否已登录且是管理员
  const socketData = getConnectionBySocketId(socket.id);
  if (!socketData || !socketData.isAdmin) {
    socket.emit('message', {
      type: 'error',
      message: '权限不足'
    });
    return;
  }

  const { roomName } = data;
  
  if (!roomName) {
    socket.emit('message', {
      type: 'error',
      message: '房间名称不能为空'
    });
    return;
  }
  
  if (roomName === '大澡堂' || roomName === '待机') {
    socket.emit('message', {
      type: 'error',
      message: '大澡堂和待机房间不能删除'
    });
    return;
  }
  
  const roomIndex = rooms.findIndex(room => room.name === roomName);
  if (roomIndex === -1) {
    socket.emit('message', {
      type: 'error',
      message: '房间不存在'
    });
    return;
  }
  
  // 从房间列表中删除
  rooms.splice(roomIndex, 1);
  await saveData(ROOMS_FILE, rooms);
  resetDataChangeTimer();
  
  // 从所有用户的房间权限中移除
  for (const accountId in userAccounts) {
    const account = userAccounts[accountId];
    const accountRoomIndex = account.rooms.indexOf(roomName);
    if (accountRoomIndex > -1) {
      account.rooms.splice(accountRoomIndex, 1);
    }
  }
  await saveData(USER_ACCOUNTS_FILE, userAccounts);
  resetDataChangeTimer();
  
  RideManager.invalidateRoom(roomName, '房间已删除');
  // 从roomUsers中删除该房间
  roomUsers.delete(roomName);
  
  socket.emit('message', {
    type: 'room-deleted',
    message: '房间删除成功'
  });
  log(`删除房间: ${roomName}`, LOG_TYPES.ADMIN);
  
  // 发送更新后的房间状态给所有客户端
  sendRoomsStatusToAll();
}

/**
 * 处理获取房间用户
 * @param {Object} data - 获取房间用户数据
 * @param {string} data.roomName - 房间名称
 * @param {Object} socket - Socket.io连接对象
 * @returns {void}
 * @example
 * // 处理获取房间用户
 * handleGetRoomUsers({ roomName: '大澡堂' }, socket);
 */
function handleGetRoomUsers(data, socket) {
  // 检查是否已登录且是管理员
  const socketData = getConnectionBySocketId(socket.id);
  if (!socketData || !socketData.isAdmin) {
    socket.emit('message', {
      type: 'error',
      message: '权限不足'
    });
    return;
  }

  const { roomName } = data;
  
  if (!roomName) {
    socket.emit('message', {
      type: 'error',
      message: '房间名称不能为空'
    });
    return;
  }
  
  const roomInfo = rooms.find(room => room.name === roomName);
  if (!roomInfo) {
    socket.emit('message', {
      type: 'error',
      message: '房间不存在'
    });
    return;
  }
  
  const room = roomUsers.get(roomName);
  const users = [];
  
  // 首先获取所有具有该房间权限的用户
  Object.entries(userAccounts).forEach(([accountId, account]) => {
    if (account.rooms && account.rooms.includes(roomName)) {
      // 检查该用户是否在房间中有上线记录
      let hasEntry = false;
      
      if (room) {
        // 查找该账户在房间中的所有用户项
        const userItems = room.users.filter(item => item.accountId === accountId);
        userItems.forEach(user => {
          users.push({
            ...user,
            accountId: accountId,
            online: true // 新结构中只存储在线用户
          });
          hasEntry = true;
        });
      }
      
      // 如果用户具有该房间权限但没有在房间中有任何记录，也添加到列表中
      if (!hasEntry) {
        users.push({
          username: account.username,
          uid: '',
          online: false,
          socketId: null,
          notHost: false,
          accountId: accountId
        });
      }
    }
  });
  
  socket.emit('message', {
    type: 'room-users',
    users: users,
    roomProperties: {
      name: roomInfo.name,
      ...(Jar.isJar(roomInfo) ? { type: 'jar' } : {}),
      mode: roomInfo.mode,
      count: roomInfo.count
    }
  });
  log(`发送房间 ${roomName} 的用户列表和属性给管理员`, LOG_TYPES.DEBUG);
}

/**
 * 处理移动用户
 * @param {Object} data - 移动用户数据
 * @param {string} data.uid - 用户UID
 * @param {string} data.fromRoom - 源房间名称
 * @param {string} data.toRoom - 目标房间名称
 * @param {boolean} [data.confirmGrantPermission] - 是否确认赋予权限并移动
 * @param {Object} socket - Socket.io连接对象
 * @returns {void}
 * @example
 * // 处理移动用户
 * handleMoveUser({ uid: '123456', fromRoom: '大澡堂', toRoom: '待机' }, socket);
 * // 确认赋予权限并移动
 * handleMoveUser({ uid: '123456', fromRoom: '大澡堂', toRoom: '待机', confirmGrantPermission: true }, socket);
 */
async function handleMoveUser(data, socket) {
  // 检查是否已登录且是管理员
  const socketData = getConnectionBySocketId(socket.id);
  if (!socketData || !socketData.isAdmin) {
    socket.emit('message', {
      type: 'error',
      message: '权限不足'
    });
    return;
  }

  const { uid, fromRoom, toRoom, confirmGrantPermission } = data;
  
  if (!uid || !fromRoom || !toRoom) {
    socket.emit('message', {
      type: 'error',
      message: '参数不足'
    });
    return;
  }
  
  if (!rooms.some(room => room.name === fromRoom) || !rooms.some(room => room.name === toRoom)) {
    socket.emit('message', {
      type: 'error',
      message: '房间不存在'
    });
    return;
  }
  
  if (fromRoom === toRoom) {
    socket.emit('message', {
      type: 'error',
      message: '源房间和目标房间不能相同'
    });
    return;
  }
  
  const fromRoomObj = roomUsers.get(fromRoom);
  if (!fromRoomObj) {
    socket.emit('message', {
      type: 'error',
      message: '源房间中没有用户'
    });
    return;
  }
  
  // 查找用户
  let userToMove = null;
  let userAccountId = null;
  
  const userItemIndex = fromRoomObj.users.findIndex(item => item.uid === uid);
  if (userItemIndex !== -1) {
    userToMove = fromRoomObj.users[userItemIndex];
    userAccountId = userToMove.accountId;
  }
  
  if (!userToMove) {
    socket.emit('message', {
      type: 'error',
      message: '用户不存在'
    });
    return;
  }
  
  if (roomUsers.get(toRoom)?.users.some(user => user.uid === uid)) {
    return emitSocketError(socket, '该用户已在目标房间中', 'move-user');
  }

  // 检查用户是否具有目标房间的权限
  const userAccount = userAccounts[userAccountId];
  const reason = Jar.validate(userToMove, rooms.find(r => r.name === toRoom));
  if (reason || (userToMove.roomType === 'jar' && (userAccount?.isFrozen || Jar.occupied(uid, userToMove.socketId))))
    return emitSocketError(socket, reason || '盗罐席位暂不可用', 'move-user');
  const hasRoomPermission = userAccount && userAccount.rooms && userAccount.rooms.includes(toRoom);
  
  if (!hasRoomPermission) {
    // 用户没有目标房间权限
    if (confirmGrantPermission !== true) {
      // 未确认，返回需要确认的消息
      socket.emit('message', {
        type: 'move-user-permission-required',
        uid: uid,
        username: userToMove.username,
        fromRoom: fromRoom,
        toRoom: toRoom,
        message: `用户 ${userToMove.username} (${uid}) 没有房间 ${toRoom} 的权限，是否赋予权限并移动？`
      });
      return;
    }
    // 已确认，先赋予权限
    if (userAccount) {
      const updatedRooms = [...(userAccount.rooms || []), toRoom];
      saveDataSync(USER_ACCOUNTS_FILE, { ...userAccounts, [userAccountId]: { ...userAccount, rooms: updatedRooms } });
      userAccount.rooms = updatedRooms;
      log(`管理员为用户 ${userAccountId} 赋予房间 ${toRoom} 的权限`, LOG_TYPES.ADMIN, { accountId: userAccountId, room: toRoom, action: '赋予房间权限' });
    }
  }
  
  // 从源房间中删除
  fromRoomObj.users.splice(userItemIndex, 1);
  
  // 如果房间为空，从roomUsers中移除
  if (fromRoomObj.users.length === 0) {
    roomUsers.delete(fromRoom);
  }
  
  // 确保目标房间存在
  const toRoomObj = getOrCreateRoom(toRoom);
  
  // 添加用户到目标房间
  RideManager.queueOrder.delete(userToMove);
  if (userToMove.roomType === 'jar') userToMove.joinedAt = Date.now();
  toRoomObj.users.push(userToMove);
  const userConnection = getConnectionBySocketId(userToMove.socketId);
  if (userConnection?.uid === uid && userConnection.roomName === fromRoom) {
    setConnectionUserInfo(userToMove.socketId, { roomName: toRoom });
  }
  
  socket.emit('message', {
    type: 'user-moved',
    message: '用户移动成功'
  });
  
  // 发送更新后的房间状态给所有客户端
  sendRoomsStatusToAll();
  
  // 检查源房间和目标房间是否需要发车
  scheduleRideCheck(fromRoom);
  scheduleRideCheck(toRoom);
}

// 两种编辑入口都在保存成功后发布配置，避免重试撮合时采用尚未写入的发车条件。
function commitRoomEdit(index, next) {
  const previousName = rooms[index].name;
  const edited = rooms.slice();
  edited[index] = next;
  const renamed = previousName !== next.name;
  const grants = new Map();
  if (renamed) {
    for (const [id, account] of Object.entries(userAccounts)) {
      if (account.rooms.includes(previousName)) {
        grants.set(id, account.rooms.map(name => name === previousName ? next.name : name));
      }
    }
  }

  saveDataSync(ROOMS_FILE, edited);
  if (renamed) {
    try {
      const accounts = { ...userAccounts };
      for (const [id, permissions] of grants) accounts[id] = { ...accounts[id], rooms: permissions };
      saveDataSync(USER_ACCOUNTS_FILE, accounts);
    } catch (error) {
      saveDataSync(ROOMS_FILE, rooms);
      throw error;
    }
  }

  rooms[index] = next;
  if (renamed) {
    // 只更新房权，保留已有账号对象及其关联的统计。
    for (const [id, permissions] of grants) userAccounts[id].rooms = permissions;
    RideManager.invalidateRoom(previousName, '房间已改名');
    if (roomUsers.has(previousName)) {
      const queue = roomUsers.get(previousName);
      roomUsers.delete(previousName);
      roomUsers.set(next.name, queue);
    }
  }
  resetDataChangeTimer();
  if (roomUsers.get(next.name)?.users.length) scheduleRideCheck(next.name);
}

/**
 * 处理编辑房间名称
 * @param {Object} data - 编辑房间名称数据
 * @param {string} data.roomName - 当前房间名称
 * @param {string} data.newRoomName - 新房间名称
 * @param {Object} socket - Socket.io连接对象
 * @returns {Promise<void>}
 * @example
 * // 处理编辑房间名称
 * await handleEditRoomName({ roomName: '旧房间', newRoomName: '新房间' }, socket);
 */
async function handleEditRoomName(data, socket) {
  // 检查是否已登录且是管理员
  const socketData = getConnectionBySocketId(socket.id);
  if (!socketData || !socketData.isAdmin) {
    socket.emit('message', {
      type: 'error',
      message: '权限不足'
    });
    return;
  }

  const { roomName, newRoomName } = data;
  
  if (!isValidRoomName(roomName) || !isValidRoomName(newRoomName)) {
    socket.emit('message', {
      type: 'error',
      message: '房间名称不能为空'
    });
    return;
  }
  
  if (roomName === '大澡堂' || roomName === '待机') {
    socket.emit('message', {
      type: 'error',
      message: '大澡堂和待机房间不能改名'
    });
    return;
  }
  
  const roomIndex = rooms.findIndex(room => room.name === roomName);
  if (roomIndex === -1) {
    socket.emit('message', {
      type: 'error',
      message: '房间不存在'
    });
    return;
  }
  
  if (rooms.some(room => room.name === newRoomName)) {
    socket.emit('message', {
      type: 'error',
      message: '新房间名称已存在'
    });
    return;
  }
  
  commitRoomEdit(roomIndex, { ...rooms[roomIndex], name: newRoomName });

  socket.emit('message', {
    type: 'room-edited',
    message: '房间名称修改成功'
  });
  
  log(`将房间 ${roomName} 改名为 ${newRoomName}`, LOG_TYPES.ADMIN);
  
  // 发送更新后的房间状态给所有客户端
  sendRoomsStatusToAll();
}

/**
 * 处理编辑房间属性
 * @param {Object} data - 编辑房间属性数据
 * @param {string} data.roomName - 当前房间名称
 * @param {string} data.newRoomName - 新房间名称
 * @param {string} data.roomMode - 房间模式
 * @param {number} data.roomCount - 发车人数
 * @param {Object} socket - Socket.io连接对象
 * @returns {Promise<void>}
 * @example
 * // 处理编辑房间属性
 * await handleEditRoomProperties({ roomName: '旧房间', newRoomName: '新房间', roomMode: 'random', roomCount: 4 }, socket);
 */
async function handleEditRoomProperties(data, socket) {
  // 检查是否已登录且是管理员
  const socketData = getConnectionBySocketId(socket.id);
  if (!socketData || !socketData.isAdmin) {
    socket.emit('message', {
      type: 'error',
      message: '权限不足'
    });
    return;
  }

  const { roomName, newRoomName, roomMode, roomCount } = data;
  
  if (!isValidRoomName(roomName) || !isValidRoomName(newRoomName)) {
    socket.emit('message', {
      type: 'error',
      message: '房间名称不能为空'
    });
    return;
  }
  
  const roomIndex = rooms.findIndex(room => room.name === roomName);
  if (roomIndex === -1) {
    socket.emit('message', {
      type: 'error',
      message: '房间不存在'
    });
    return;
  }
  
  if (newRoomName !== roomName && rooms.some(room => room.name === newRoomName)) {
    socket.emit('message', {
      type: 'error',
      message: '新房间名称已存在'
    });
    return;
  }
  
  if (!['random', 'points', 'vip', 'none'].includes(roomMode)) {
    emitSocketError(socket, '房间模式无效');
    return;
  }
  const normalizedRoomCount = Number(roomCount);
  if (!Number.isInteger(normalizedRoomCount) || normalizedRoomCount < 1 || normalizedRoomCount > 20) {
    emitSocketError(socket, '发车人数必须为1到20之间的整数');
    return;
  }

  const jar = data.roomType == null ? Jar.isJar(rooms[roomIndex]) : data.roomType === 'jar';
  if (jar && (normalizedRoomCount !== 4 || roomMode === 'none' || ['大澡堂', '待机'].includes(newRoomName)))
    return emitSocketError(socket, '盗罐需要独立四人发车房间');
  if (jar !== Jar.isJar(rooms[roomIndex]) &&
      (roomUsers.get(roomName)?.users.length || RideManager.getRoomActiveRide(roomName)))
    return emitSocketError(socket, '请在房间无人排队或启动时更改玩法');
  const mode = jar ? 'random' : roomMode;
  commitRoomEdit(roomIndex, { ...rooms[roomIndex], type: jar ? 'jar' : undefined, name: newRoomName, mode, count: normalizedRoomCount });

  socket.emit('message', {
    type: 'room-edited',
    message: '房间属性修改成功'
  });
  
  log(`更新房间 ${roomName} 的属性: 新名称=${newRoomName}, 发车模式=${mode}, 发车人数=${roomCount}`, LOG_TYPES.ADMIN);
  
  // 发送更新后的房间状态给所有客户端
  sendRoomsStatusToAll();
}

/**
 * 检查并处理发车逻辑
 * @param {string} roomName - 房间名称
 * @returns {Promise<void>}
 * @example
 * // 检查并处理发车
 * await checkAndHandleRide('大澡堂');
 */

/**
 * 调度发车检查（带防抖机制）
 * @param {string} roomName - 房间名称
 */
function scheduleRideCheck(roomName, retry = 0) {
  if (groupPurchasingFrozen || restartPending) return;
  if (roomRideCheckTimers.has(roomName)) {
    const existingTimer = roomRideCheckTimers.get(roomName);
    timerManager.clearTimeout(existingTimer);
    log(`房间 ${roomName} 的发车检查计时器已重置`, LOG_TYPES.DEBUG);
  }

  const delay = 1000 * (2 ** retry);
  const timerId = timerManager.setTimeout(async () => {
    if (roomRideCheckTimers.get(roomName) !== timerId) return;
    roomRideCheckTimers.delete(roomName);
    await checkAndHandleRideInternal(roomName, retry);
  }, delay);

  roomRideCheckTimers.set(roomName, timerId);
  log(`房间 ${roomName} 的发车检查已安排，${delay / 1000}秒后执行`, LOG_TYPES.DEBUG);
}

function scheduleQueuedRideChecks() {
  for (const [roomName, room] of roomUsers) {
    if (room.users.length > 0) scheduleRideCheck(roomName);
  }
}

function rideCandidates(roomInfo, room) {
  // 一个桌面连接同一时间只能为一个 BetterGI 进程准备一席，同账号的其他连接不受影响。
  const occupiedUids = new Set();
  const busy = activePlaceholders(occupiedUids);
  for (const id of RideManager.protectedSockets.keys()) busy.add(id);
  for (const recovery of RideManager.launchRecoveries.values()) busy.add(recovery.seat.socketId);
  for (const ride of RideManager.activeRides.values()) {
    for (const rider of ride.riders) busy.add(rider.socketId);
  }
  const onlineUsers = room.users.filter(item => !item.disconnected && userAccounts[item.accountId] &&
    !userAccounts[item.accountId].isFrozen && io.sockets.sockets.has(item.socketId) &&
    !Jar.occupied(item.uid, item.socketId) && !busy.has(item.socketId) && !occupiedUids.has(item.uid));
  function selectMembers(host, candidates) {
    if (roomInfo.count === 1) return [];
    const connections = new Set([host.socketId]);
    const selected = [];
    for (const candidate of candidates) {
      if (connections.has(candidate.socketId) || candidate.uid === host.uid) continue;
      connections.add(candidate.socketId);
      selected.push(candidate);
      if (selected.length === roomInfo.count - 1) break;
    }
    return selected;
  }
  return { onlineUsers, selectMembers };
}

function jarRoomStatus(config, room) {
  if (!Jar.isJar(config)) return {};
  const status = { type: 'jar' };
  if (!room?.users.length) return status;
  const { onlineUsers, selectMembers } = rideCandidates(config, room);
  if (!onlineUsers.length) return status;
  const { missingRole } = Jar.select(config, onlineUsers, selectMembers);
  if (missingRole) status.missingRole = missingRole;
  return status;
}

// 管理员确认只对本次撮合有效。仍按当前资格和队列选人，不修改房间人数或自动发车规则。
async function handleForceJarRide({ roomName, confirmed }, socket) {
  const admin = requireAdmin(socket);
  if (!admin) return;
  const reject = message => emitSocketError(socket, message, 'force-jar-ride');
  if (confirmed !== true) return reject('请先确认强制发车');
  const config = rooms.find(room => room.name === roomName);
  if (!Jar.isJar(config) || config.count !== 4 || config.mode === 'none') return reject('仅可在盗罐发车房间操作');
  if (groupPurchasingFrozen || restartPending) return reject('发车已暂停或服务端即将重启');
  if (RideManager.roomLocks.get(roomName) || RideManager.getRoomActiveRide(roomName)) return reject('该房间正在发车');
  const result = await checkAndHandleRideInternal(roomName, 0, true);
  if (!result?.rideId) return reject(result?.reason || '该房间暂无可发车的地主');
  log('管理员强制发车，实际 ' + result.count + ' 席', LOG_TYPES.ADMIN,
    { accountId:admin.accountId, room:roomName, rideId:result.rideId });
  socket.emit('message', { type:'jar-ride-forced', roomName, ...result });
}

/**
 * 实际执行发车检查（带锁机制）
 * @param {string} roomName - 房间名称
 */
async function checkAndHandleRideInternal(roomName, retry = 0, forceJar = false) {
  // 已排定的检查可能在冻结发车或受理重启后才执行。
  if (groupPurchasingFrozen || restartPending) return;
  if (RideManager.roomLocks.get(roomName)) return;
  const roomInfo = rooms.find(room => room.name === roomName);
  const room = roomUsers.get(roomName);
  if (!roomInfo || !room || roomInfo.mode === 'none') return;
  if (forceJar && !Jar.isJar(roomInfo)) return;
  if (Jar.isJar(roomInfo) && roomInfo.count !== 4) return;

  RideManager.roomLocks.set(roomName, true);
  try {
    const { onlineUsers, selectMembers } = rideCandidates(roomInfo, room);

    // 检查人数是否大于等于房间的发车人数
    if (!forceJar && onlineUsers.length < roomInfo.count) {
      log(`房间 ${roomName} 在线用户数 ${onlineUsers.length}，需要至少 ${roomInfo.count} 人才能发车`, LOG_TYPES.DEBUG, { room: roomName, current: onlineUsers.length, required: roomInfo.count });
      return;
    }

    // 检查是否所有人都不当房主
    const hostEligibleUsers = onlineUsers.filter(user => Jar.isJar(roomInfo) || !user.notHost);
    if (hostEligibleUsers.length === 0) {
      log(`房间 ${roomName} 没有符合条件担任房主的用户`, LOG_TYPES.DEBUG, { room: roomName });
      return;
    }

    // 根据房间的发车模式选择房主
    let host;
    let teamMembers;
    if (Jar.isJar(roomInfo)) {
      ({ host, teamMembers } = Jar.select(roomInfo, onlineUsers, selectMembers, forceJar));
    } else if (roomInfo.mode === 'random') { // 顺序发车
      // 选择最早进入房间且没有勾选不当房主的用户作为房主
      // 按照用户加入房间的顺序排序（这里假设onlineUsers已经按照加入顺序排序）
      host = hostEligibleUsers[0];

      // 选择其他用户作为队员
      teamMembers = selectMembers(host, onlineUsers);
    } else if (roomInfo.mode === 'points') { // 积分优先
      // 选择积分最高且没有勾选不当房主的用户作为房主
      // 如果积分相同，则选择相同积分中进入房间最早的
      hostEligibleUsers.sort((a, b) => {
        // 首先比较积分
        const pointsA = userAccounts[a.accountId]?.points || 0;
        const pointsB = userAccounts[b.accountId]?.points || 0;
        if (pointsA !== pointsB) {
          return pointsB - pointsA; // 积分高的排前面
        }
        // 积分相同，比较加入时间（这里假设onlineUsers已经按照加入顺序排序）
        return 0; // 保持原顺序
      });
      host = hostEligibleUsers[0];

      // 选择其他用户作为队员
      teamMembers = selectMembers(host, onlineUsers);
    } else if (roomInfo.mode === 'vip') { // VIP包间
      // 分为两组：没勾选不当房主的（第一组，只能当房主），勾选了的（第二组，只能当队员）
      const group1 = onlineUsers.filter(user => !user.notHost); // 只能当房主
      const group2 = onlineUsers.filter(user => user.notHost); // 只能当队员

      // 检查是否满足发车条件：第一组人数>=1，第二组人数>=发车人数-1
      if (group1.length < 1 || group2.length < roomInfo.count - 1) {
        log(`房间 ${roomName} VIP模式条件不满足: 第一组=${group1.length}, 第二组=${group2.length}, 需要第一组>=1且第二组>=${roomInfo.count - 1}`, LOG_TYPES.DEBUG, { room: roomName, group1: group1.length, group2: group2.length, required: roomInfo.count - 1 });
        return;
      }

      // 按原顺序选择能与独立队员连接组满一车的首位房主。
      for (const candidate of group1) {
        host = candidate;
        teamMembers = selectMembers(host, group2);
        if (teamMembers.length === roomInfo.count - 1) break;
      }
    }

    // 检查是否已经有该房间的活跃发车任务
    const existingRide = RideManager.getRoomActiveRide(roomName);
    if (existingRide) {
      log(`房间 ${roomName} 已有活跃发车 (${existingRide.rideId})，跳过`, LOG_TYPES.DEBUG, { room: roomName });
      return;
    }

    if (!host || (!forceJar && teamMembers.length !== roomInfo.count - 1)) {
      log(`房间 ${roomName} 可用的独立桌面连接不足`, LOG_TYPES.DEBUG, { room: roomName });
      return;
    }

    // 检查所有选中的骑手是否已经在其他发车任务中
    const allRiders = [host, ...teamMembers];
    for (const rider of allRiders) {
      if (RideManager.isUserInAnyRide(rider.uid)) {
        // 找到骑手所在的发车
        let existingRoomName = 'unknown';
        for (const [rideId, ride] of RideManager.activeRides.entries()) {
          if (ride.riders && ride.riders.some(r => r.uid === rider.uid)) {
            existingRoomName = ride.roomName;
            break;
          }
        }
        log(`骑手 ${rider.username} (${rider.uid}) 已在房间 ${existingRoomName} 的发车中`, LOG_TYPES.RIDE, { username: rider.username, uid: rider.uid, room: existingRoomName });
        return;
      }
    }

    // 构建发车信息
    const rideInfo = {
      ...(Jar.isJar(roomInfo) ? { roomType: 'jar', day: getTodayDateStr(), route: 'winter-1' } : {}),
      ...(forceJar ? { forcedSeats: allRiders.length } : {}),
      host: {
        ...Jar.identity(host),
        username: host.username,
        uid: host.uid,
        memberOnly: host.memberOnly ?? Boolean(host.notHost)
      },
      members: teamMembers.map(member => ({
        ...Jar.identity(member),
        username: member.username,
        uid: member.uid,
        memberOnly: member.memberOnly ?? Boolean(member.notHost)
      })),
      room: roomName
    };

    let rideRecord;
    try {
      // 生成发车标识：日期-房间-第几次发车
      const createdAt = Date.now();
      const dateStr = getRideDateString(createdAt);
      const byRoom = getRoomRideNumbers(dateStr);
      const rideNumber = (byRoom.get(roomName) || 0) + 1;
      const rideId = `${dateStr}-${roomName}-${rideNumber}`;

      // 保存发车记录（用于炸车处理）
      rideRecord = {
        ...Jar.identity(host),
        rideId: rideId,
        roomName: roomName,
        riders: allRiders.map(rider => ({
          ...Jar.identity(rider),
          username: rider.username,
          uid: rider.uid,
          accountId: rider.accountId
        })),
        rideInfo: rideInfo,
        createdAt,
        status: 'waiting_for_ready',
        charged: false,
        crashReports: []
      };
      saveRideRecord(rideRecord);
      byRoom.set(roomName, rideNumber);
    } catch (error) {
      // 记录尚未保存，不动队列、不通知发车。重试时重新检查当前房间和每个席位。
      if (forceJar) {
        handleError(error, `房间 ${roomName} 强制发车记录保存失败`);
        return { reason:'发车记录保存失败，未发车' };
      }
      handleError(error, `房间 ${roomName} 创建发车记录失败，${retry < 3 ? '等待重试' : '重试已达上限'}`);
      if (retry < 3) scheduleRideCheck(roomName, retry + 1);
      return;
    }
    const { rideId } = rideRecord;
    const rideData = RideManager.createRideState(roomName, host, teamMembers);
    rideData.record = rideRecord;
    RideManager.activeRides.set(rideId, rideData);
    currentProcessRideIds.add(rideId);
    rideRecords.push(rideRecord);

    // 限制rideRecords数组大小，只保留最近的1000条记录
    if (rideRecords.length > 1000) {
      rideRecords.shift();
    }

    // 发送发车消息
    log(`开始发车，${allRiders.length} 席，房主 ${host.username}`, LOG_TYPES.RIDE,
      { rideId, room: roomName, accountId: host.accountId, uid: host.uid });

    allRiders.forEach(rider => {
      const socket = io.sockets.sockets.get(rider.socketId);
      if (socket) {
        socket.emit('message', {
          type: 'ride-message-1',
          rideId: rideId,
          seatUid: rider.uid,
          placeholderProtocol: 1,
          progressProtocol: 1,
          rideInfo: rideInfo,
          rideIdentifier: rideId // 发送发车标识给客户端
        });
        log(`通知 ${allRiders.indexOf(rider) + 1} 号席位准备`, LOG_TYPES.RIDE,
          { rideId, accountId: rider.accountId, uid: rider.uid, socketId: rider.socketId });
      } else {
        log('发车通知未送达：连接不存在', LOG_TYPES.WARN, { rideId, uid: rider.uid, socketId: rider.socketId });
      }
    });

    // 发车已从所有排队房间取出席位，客户端重连时不能再按旧列表恢复它们。
    sendRoomsStatusToAll();

    // 设置30秒超时
    rideData.timeoutId = timerManager.setTimeout(() => {
      const ride = RideManager.activeRides.get(rideId);
      if (ride && ride.status === RideManager.STATUS.WAITING_FOR_READY) {
        // 处理发车取消
        RideManager.handleRideCancel(rideId, '超时未收到所有回复');
      }
    }, 30000);
    if (forceJar) return { rideId, count:allRiders.length };
  } finally {
    RideManager.roomLocks.delete(roomName);
  }
}

// 处理获取可被移动端控制的连接列表
function handleGetUserConnectionsForMobile(socket) {
  // 获取当前socket的连接信息
  const socketData = getConnectionBySocketId(socket.id);
  if (!socketData) {
    socket.emit('message', {
      type: 'mobile-connections-list',
      data: {
        success: false,
        message: '未登录'
      }
    });
    return;
  }

  // 获取当前账户的连接（只获取该移动端账户自己的非移动端连接）
  const userConn = userConnections.get(socketData.accountId);
  if (!userConn) {
    socket.emit('message', {
      type: 'mobile-connections-list',
      data: {
        success: true,
        connections: []
      }
    });
    return;
  }

  const connections = [];
  log(`遍历用户连接，总数: ${userConn.connections.length}`, LOG_TYPES.DEBUG);
  for (const conn of userConn.connections) {
    log(`检查连接: ${conn.connectionId}, isMobile: ${conn.isMobile}, socketId: ${conn.socketId}`, LOG_TYPES.DEBUG);
    // 跳过移动端连接本身
    if (conn.isMobile) {
      log(`跳过移动端连接: ${conn.connectionId}`, LOG_TYPES.DEBUG);
      continue;
    }

    // 检查socket是否有效
    const socketInstance = io.sockets.sockets.get(conn.socketId);
    if (!socketInstance) {
      log(`跳过无效连接: ${conn.connectionId}`, LOG_TYPES.DEBUG);
      continue;
    }

    // 同一连接可排队多个房间，最近一次操作的 UID 不代表当前队列。
    const queued = findUsersBySocketId(conn.socketId);
    const current = queued.find(item => item.uid === conn.uid && item.roomName === conn.roomName) || queued[0];
    connections.push({
      connectionId: conn.connectionId || '连接',
      connectionName: conn.connectionName || conn.connectionId || '连接',
      accountId: socketData.accountId,
      uid: current?.uid || '',
      roomName: current?.roomName || '',
      status: current ? 'online' : 'offline'
    });
  }

  socket.emit('message', {
    type: 'mobile-connections-list',
    data: {
      success: true,
      connections: connections
    }
  });
}

// 处理移动端命令
function emitMobileCommandError(socket, requestId, message) {
  socket.emit('message', {
    type: 'mobile-command-result',
    data: { success: false, requestId: requestId || '', message }
  });
}

function emitRemoteChunkAck(socket, requestId, sequence, success, message = '') {
  if (!socket?.connected) return;
  socket.emit('message', {
    type: 'mobile-command-upload-ack',
    requestId,
    sequence,
    success: Boolean(success),
    message
  });
}

function resolveMobileTarget(socket, targetConnectionId) {
  const senderData = getConnectionBySocketId(socket.id);
  if (!senderData || senderData.isAdmin || !senderData.connection?.isMobile) return null;
  const accountConnection = userConnections.get(senderData.accountId);
  const targetConn = accountConnection?.connections.find(conn => conn.connectionId === targetConnectionId);
  if (!targetConn || targetConn.isMobile) return null;
  const targetSocket = io.sockets.sockets.get(targetConn.socketId);
  if (!targetSocket) return null;
  return { senderData, targetConn, targetSocket };
}

// 桌面端回传的截图、日志分片和元数据统一走此通道。
function handleMobileCommandData(message, socket) {
  const { targetSocketId, requestId, dataType, sequence, totalChunks, chunk, payload } = message || {};
  const senderData = getConnectionBySocketId(socket.id);
  const mobileData = targetSocketId ? getConnectionBySocketId(targetSocketId) : null;
  const mobileSocket = targetSocketId ? io.sockets.sockets.get(targetSocketId) : null;
  if (typeof requestId !== 'string' || requestId.length < 1 || requestId.length > 96) return;
  if (!senderData || senderData.isAdmin || senderData.connection?.isMobile || !mobileSocket || !mobileData || mobileData.isAdmin ||
      !mobileData.connection?.isMobile || senderData.accountId !== mobileData.accountId) {
    if (payload === undefined) emitRemoteChunkAck(socket, requestId, sequence, false, '远程请求已失效');
    if (mobileSocket) log('拒绝无效的远程数据回传', LOG_TYPES.WARN, { socketId: socket.id });
    return;
  }
  if (!getRemoteCommand(targetSocketId, requestId, socket.id)) {
    log(`拒绝未绑定的远程数据回传: socket=${socket.id}, target=${targetSocketId}, request=${requestId}`, LOG_TYPES.WARN);
    if (payload === undefined) emitRemoteChunkAck(socket, requestId, sequence, false, '远程请求已失效');
    return;
  }

  if (payload !== undefined) {
    let payloadSize = 0;
    try {
      payloadSize = Buffer.byteLength(JSON.stringify(payload));
    } catch (_) {
      clearRemoteCommand(targetSocketId, requestId, socket.id);
      emitMobileCommandError(mobileSocket, requestId, '远程元数据无效');
      return;
    }
    if (payloadSize > 256 * 1024) {
      clearRemoteCommand(targetSocketId, requestId, socket.id);
      emitMobileCommandError(mobileSocket, requestId, '远程元数据过大');
      return;
    }
    const waitsForBinary = dataType === 'screenshot-meta' || dataType === 'log-tail-meta';
    mobileSocket.emit('message', { type: 'mobile-command-data', requestId, dataType: dataType || 'json', payload, done: !waitsForBinary });
    if (!waitsForBinary) clearRemoteCommand(targetSocketId, requestId, socket.id);
    return;
  }

  const buffer = Buffer.isBuffer(chunk) ? chunk : (chunk instanceof Uint8Array ? Buffer.from(chunk) : null);
  if (!buffer || !buffer.length || buffer.length > REMOTE_CHUNK_BYTES ||
      !Number.isInteger(sequence) || sequence < 0 || !Number.isInteger(totalChunks) ||
      totalChunks < 1 || totalChunks > REMOTE_MAX_CHUNKS || sequence >= totalChunks) {
    clearRemoteCommand(targetSocketId, requestId, socket.id);
    emitRemoteChunkAck(socket, requestId, sequence, false, '远程数据分片无效');
    emitMobileCommandError(mobileSocket, requestId, '远程数据分片无效');
    return;
  }
  const key = makeRemoteTransferKey(socket.id, targetSocketId, requestId);
  let transfer = remoteTransfers.get(key);
  if (!transfer) {
    transfer = {
      desktopSocketId: socket.id,
      mobileSocketId: targetSocketId,
      requestId,
      totalChunks,
      received: new Set(),
      pendingAcks: new Set(),
      forwarded: 0,
      sent: 0,
      bytes: 0,
      updatedAt: Date.now(),
      ingressJobId: `incoming:${key}`,
      egressJobId: `remote:${key}`,
      allReceived: false,
      failed: false
    };
    remoteTransfers.set(key, transfer);
  }
  if (transfer.totalChunks !== totalChunks || transfer.received.has(sequence) ||
      transfer.bytes + buffer.length > REMOTE_MAX_TRANSFER_BYTES) {
    emitRemoteChunkAck(socket, requestId, sequence, false, '远程数据超出限制');
    cancelRemoteTransfer(key, '远程数据超出限制');
    return;
  }
  transfer.received.add(sequence);
  transfer.pendingAcks.add(sequence);
  transfer.bytes += buffer.length;
  transfer.updatedAt = Date.now();
  const completesInput = transfer.received.size === totalChunks;
  if (completesInput) transfer.allReceived = true;
  const forward = () => {
    if (transfer.failed) return false;
    const accepted = egressScheduler.enqueue({
      jobId: transfer.egressJobId,
      priority: dataType === 'image' ? TRAFFIC_PRIORITY.IMAGE : TRAFFIC_PRIORITY.TEXT,
      bytes: buffer.length,
      send: () => mobileSocket.emit('message', {
        type: 'mobile-command-data', requestId, dataType: dataType || 'binary', sequence, totalChunks, chunk: buffer, done: completesInput
      }),
      onSent: () => {
        transfer.sent++;
        transfer.updatedAt = Date.now();
        if (transfer.sent === transfer.totalChunks) {
          remoteTransfers.delete(key);
          clearRemoteCommand(targetSocketId, requestId, socket.id);
        }
      },
      onError: () => cancelRemoteTransfer(key, '远程数据转发失败')
    });
    if (!accepted) {
      transfer.failed = true;
      cancelRemoteTransfer(key, '服务端传输队列已满');
      return false;
    }
    transfer.forwarded++;
    if (transfer.allReceived && transfer.forwarded === transfer.totalChunks) {
      egressScheduler.close(transfer.egressJobId);
    }
    return true;
  };
  const accepted = ingressScheduler.enqueue({
    jobId: transfer.ingressJobId,
    priority: dataType === 'image' ? TRAFFIC_PRIORITY.IMAGE : TRAFFIC_PRIORITY.TEXT,
    bytes: buffer.length,
    send: () => {
      const forwarded = forward();
      if (transfer.pendingAcks.delete(sequence)) {
        emitRemoteChunkAck(socket, requestId, sequence, forwarded, forwarded ? '' : '服务端传输队列已满');
      }
    },
    onError: () => cancelRemoteTransfer(key, '入口流量调度失败')
  });
  if (!accepted) {
    transfer.failed = true;
    cancelRemoteTransfer(key, '服务端入口队列已满');
    return;
  }
  if (completesInput) ingressScheduler.close(transfer.ingressJobId);
}

async function handleMobileCommand(message, socket) {
  const { targetConnectionId, command, params, requestId } = message.data || {};
  
  // 获取当前socket的连接信息
  const socketData = getConnectionBySocketId(socket.id);
  if (!socketData || socketData.isAdmin || !socketData.connection?.isMobile) {
    socket.emit('message', {
      type: 'mobile-command-result',
      data: {
        success: false,
        message: '未登录'
      }
    });
    return;
  }
  
  const target = resolveMobileTarget(socket, targetConnectionId);
  const targetSocket = target?.targetSocket;
  if (!targetSocket) {
    return emitMobileCommandError(socket, requestId, '未找到目标连接');
  }
  if (command === 'execute-cmd' && (typeof params?.command !== 'string' || params.command.length === 0 || params.command.length > 8192)) {
    emitMobileCommandError(socket, requestId, 'CMD命令长度无效');
    return;
  }
  
  if (['yjl', 'close-bgi', 'close-game'].includes(command)) {
    targetSocket.emit('message', {
      type: 'mobile-control-command', command, params: { ...params, targetSocketId: socket.id }
    });
    return;
  }

  // 执行命令
  switch (command) {
    case 'cancel-screenshot': {
      if (typeof requestId !== 'string' || !requestId || requestId.length > 96) return;
      const pending = getRemoteCommand(socket.id, requestId, targetSocket.id);
      if (pending?.command !== 'get-screenshot') return;
      cancelRemoteTransfer(makeRemoteTransferKey(targetSocket.id, socket.id, requestId), '', false);
      clearRemoteCommand(socket.id, requestId, targetSocket.id);
      targetSocket.emit('message', { type: 'mobile-control-command', command, requestId, params: { targetSocketId: socket.id } });
      break;
    }
    case 'online':
    case 'offline': {
      const { uid, roomName, username, notHost } = params || {};
      if (!uid || !roomName) return emitMobileCommandError(socket, requestId, '缺少 UID 或房间');
      // 用已验证的目标桌面连接执行排队逻辑，手机和桌面收到同一次操作的实际结果。
      const action = { uid: String(uid), room: roomName, operatorAccountId: socketData.accountId };
      let result;
      if (command === 'online') {
        result = await handleUserOnline({ ...action, ...Jar.identity(params), username: username || '移动端', notHost: Boolean(notHost) }, targetSocket, socket);
      } else {
        const queued = roomUsers.get(roomName)?.users.find(item => item.uid === action.uid);
        const active = RideManager.getRoomActiveRide(roomName)?.ride.riders.find(item => item.uid === action.uid);
        const recovery = RideManager.launchRecoveries.get(action.uid);
        const pendingSeat = recovery?.removedUsersCache.some(item => item.originalRoom === roomName) ? recovery.seat : null;
        if (params.cancelledRideId !== undefined && params.cancelledRideId !== recovery?.record.rideId) {
          return emitMobileCommandError(socket, requestId, '本车自动重排已结束');
        }
        const checking = RideManager.onlineChecks.has(onlineCheckKey(targetSocket.id, action.uid, roomName));
        if (!checking && (queued || active || pendingSeat)?.socketId !== targetSocket.id) {
          return emitMobileCommandError(socket, requestId, '该用户不在所选连接的指定房间中');
        }
        result = handleUserOffline({ ...action, cancelledRideId: params.cancelledRideId, reason: '移动端手动下线' }, targetSocket);
      }
      socket.emit('message', { type: 'mobile-command-result', data: { ...result, command, requestId, targetConnectionId, uid: action.uid, room: roomName } });
      break;
    }
    case 'execute-schedule':
    case 'get-schedules':
    case 'get-screenshot':
    case 'get-client-log-files':
    case 'get-client-log-tail':
    case 'get-bgi-log-files':
    case 'get-bgi-log-tail':
    case 'execute-cmd':
    case 'reset-cmd':
    case 'list-executables':
    case 'run-executable':
      {
        const effectiveRequestId = requestId || `remote-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
        if (typeof effectiveRequestId !== 'string' || effectiveRequestId.length < 1 || effectiveRequestId.length > 96) {
          emitMobileCommandError(socket, '', '远程请求编号无效');
          break;
        }
        const commandKey = makeRemoteCommandKey(socket.id, effectiveRequestId);
        const existingCommand = remoteCommandTimers.get(commandKey);
        if (existingCommand) {
          emitMobileCommandError(socket, effectiveRequestId, '远程请求编号重复');
          break;
        }
        // 旧手机没有请求编号，内部仍跟踪执行状态，对外保留原回执格式。
        const legacySchedule = command === 'execute-schedule' && !requestId;
        const wireId = legacySchedule ? undefined : effectiveRequestId;
        const pendingCommands = Array.from(remoteCommandTimers.values()).filter(item => item.mobileSocketId === socket.id);
        // 手机上切换电脑后再切回来会重建列表，不能再次触发同一台电脑的未完成调度。
        if (command === 'execute-schedule' && pendingCommands.some(item =>
            item.command === command && item.desktopSocketId === targetSocket.id)) {
          return emitMobileCommandError(socket, wireId, '正在等待该电脑的调度执行结果');
        }
        if (pendingCommands.length >= REMOTE_MAX_PENDING_COMMANDS) {
          emitMobileCommandError(socket, wireId, '待处理的远程请求过多');
          break;
        }
        const timeout = setTimeout(() => {
          remoteCommandTimers.delete(commandKey);
          cancelRemoteTransfer(makeRemoteTransferKey(targetSocket.id, socket.id, effectiveRequestId), '', false);
          if (socket.connected) emitMobileCommandError(socket, wireId, '远程操作超时');
        }, TRAFFIC_TRANSFER_TIMEOUT);
        remoteCommandTimers.set(commandKey, {
          timer: timeout,
          command, legacySchedule,
          sourceConnectionId: targetConnectionId,
          desktopSocketId: targetSocket.id,
          mobileSocketId: socket.id,
          requestId: effectiveRequestId
        });
        targetSocket.emit('message', {
          type: 'mobile-control-command',
          command,
          requestId: wireId,
          params: { ...(params || {}), requestId: wireId, targetSocketId: socket.id }
        });
        break;
      }
    default:
      socket.emit('message', {
        type: 'mobile-command-result',
        data: {
          success: false,
          message: '未知命令'
        }
      });
  }
}

// 将用户端实际处理结果转发给发起命令的移动端
function handleMobileCommandExecutionResult(message, socket) {
  const { targetSocketId, success, resultMessage, command, requestId } = message || {};
  const senderData = getConnectionBySocketId(socket.id);
  const mobileSocket = targetSocketId ? io.sockets.sockets.get(targetSocketId) : null;
  const mobileData = targetSocketId ? getConnectionBySocketId(targetSocketId) : null;

  // 仅允许同一账户的用户端回报给其移动端连接，避免伪造其他用户的结果
  if (!senderData || senderData.isAdmin || senderData.connection?.isMobile || !mobileSocket || !mobileData || mobileData.isAdmin ||
      senderData.accountId !== mobileData.accountId || !mobileData.connection?.isMobile) {
    log(`拒绝无效的移动端命令回报: socket=${socket.id}, target=${targetSocketId}`, LOG_TYPES.WARN);
    return;
  }

  // 旧桌面会省略调度请求编号。仅在同一手机与桌面之间有唯一待处理调度时补齐。
  let resultId = requestId;
  if (!resultId && command === 'execute-schedule') {
    const pending = [...remoteCommandTimers.values()].filter(item => item.command === command &&
      item.mobileSocketId === targetSocketId && item.desktopSocketId === socket.id);
    if (pending.length === 1) resultId = pending[0].requestId;
  }
  const binding = resultId && getRemoteCommand(targetSocketId, resultId, socket.id);
  if (resultId && (!binding || binding.command !== command || !clearRemoteCommand(targetSocketId, resultId, socket.id))) {
    log(`拒绝未绑定的移动端命令回报: socket=${socket.id}, target=${targetSocketId}, request=${requestId}`, LOG_TYPES.WARN);
    return;
  }

  mobileSocket.emit('message', {
    type: 'mobile-command-result',
    data: {
      success: Boolean(success),
      executed: Boolean(success),
      targetConnectionId: senderData.connection.connectionId,
      command: command || '',
      requestId: binding?.legacySchedule ? '' : resultId || '',
      message: resultMessage || (success ? '目标连接已处理命令' : '目标连接处理命令失败')
    }
  });
}

// 处理获取在线用户连接信息
function handleGetOnlineUsersForTarget(message, socket) {
  const socketData = requireAuthenticated(socket);
  if (!socketData || socketData.isAdmin || !socketData.connection?.isMobile) {
    emitSocketError(socket, '仅允许已登录的移动端连接查询目标连接');
    return;
  }

  const targetConnectionId = message.data.targetConnectionId;
  const accountConnection = userConnections.get(socketData.accountId);
  const targetConn = accountConnection?.connections.find(conn => conn.connectionId === targetConnectionId);
  if (!targetConn) {
    socket.emit('message', { type: 'online-users', data: { success: false, message: '目标连接不存在' } });
    return;
  }

  const onlineUsers = [];
  for (const [roomName, room] of roomUsers) {
    for (const user of room.users) {
      if (user.socketId === targetConn.socketId) {
        onlineUsers.push({ ...Jar.identity(user), username: user.username, uid: user.uid, room: roomName, notHost: user.notHost });
      }
    }
  }
  socket.emit('message', { type: 'online-users', data: { success: true, users: onlineUsers } });
}

function handleGetOnlineUsers(socket) {
  // 检查是否已登录且是管理员
  const socketData = getConnectionBySocketId(socket.id);
  if (!socketData || !socketData.isAdmin) {
    socket.emit('message', {
      type: 'error',
      message: '权限不足'
    });
    return;
  }

  // 以当前队列为准。移动、改名或发车后，连接缓存里的房间可能已失效。
  const queuedBySocket = new Map();
  for (const [roomName, room] of roomUsers) {
    for (const {socketId, uid} of room.users) {
      if (!queuedBySocket.has(socketId)) queuedBySocket.set(socketId, []);
      queuedBySocket.get(socketId).push({roomName, uid});
    }
  }

  // 构建所有socket连接的用户信息（排除管理端）
  const socketUsers = {};
  for (const connData of getAllConnections()) {
    const socketId = connData.socketId;
    // 跳过管理员连接
    if (connData.isAdmin) continue;
    // 验证socket是否仍然有效
    const socketInstance = io.sockets.sockets.get(socketId);
    if (!socketInstance) {
      // Socket已断开，从连接管理中清理
      deleteConnection(socketId);
      log(`清理无效socket连接: ${socketId}`, LOG_TYPES.CLEANUP);
      continue;
    }
    
    // 排除管理端连接
    if (!connData.isAdmin) {
      const accountId = connData.accountId;
      if (!socketUsers[accountId]) {
        socketUsers[accountId] = {
          accountId: accountId,
          username: userAccounts[accountId] ? userAccounts[accountId].username : accountId,
          sockets: []
        };
      }
      const queued = queuedBySocket.get(socketId) || [];
      const current = queued.find(item => item.uid === connData.uid && item.roomName === connData.roomName) || queued[0];
      socketUsers[accountId].sockets.push({
        socketId: socketId,
        roomName: current?.roomName || '未加入房间',
        uid: current?.uid || '未上线',
        connectionId: connData.connectionId || '连接'
      });
    }
  }

  // 转换为数组并计算连接数（基于sockets数组长度）
  const sortedSocketUsers = Object.values(socketUsers)
    .map(user => ({
      ...user,
      connections: user.sockets.length
    }))
    .filter(user => user.connections > 0)
    .sort((a, b) => b.connections - a.connections);

  socket.emit('message', {
    type: 'online-users',
    data: sortedSocketUsers
  });
  log(`发送在线用户连接信息给客户端，包含 ${sortedSocketUsers.length} 个用户`, LOG_TYPES.DEBUG);
}

// -------------------- 炸车报告处理 --------------------
/**
 * 处理收益报告
 * @param {Object} message - 收益报告消息
 * @param {string} message.gameAccount - 游戏账户名
 * @param {number} message.expGain - 经验收益
 * @param {number} message.moraGain - 摩拉收益
 * @param {Object} socket - Socket.io连接对象
 * @example
 * // 处理收益报告
 * handleReportGain({ gameAccount: '旅行者', expGain: 12500, moraGain: 50000 }, socket);
 */
/**
 * 获取或创建收益记录文件
 * @param {string} dateStr - 日期字符串，格式为 YYYY-MM-DD
 * @returns {Object} - 收益记录对象
 */
function getOrCreateGainRecords(dateStr) {
  // 构建文件路径
  const filePath = path.join(gainRecordsDir, `${dateStr}.json`);

  // 确保目录存在
  if (!fs.existsSync(gainRecordsDir)) {
    fs.mkdirSync(gainRecordsDir, { recursive: true });
    log(`创建收益记录目录: ${gainRecordsDir}`, LOG_TYPES.INFO);
  }

  // 读取现有记录
  let records = {};
  const fileExists = fs.existsSync(filePath);
  if (fileExists) {
    records = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!isRecordMap(records) || Object.values(records).some(items => !Array.isArray(items))) {
      throw new Error('收益历史格式无效，保留原文件');
    }
  } else {
    // 新文件添加兜底记录
    records['莫酱'] = [{
      gameAccount: '莫酱',
      expGain: 0,
      moraGain: 0,
      reportedAt: Date.now()
    }];
    saveDataSync(filePath, records);
    log(`创建收益记录文件: ${filePath}`, LOG_TYPES.INFO);
  }

  return records;
}

/**
 * 获取今天的日期字符串（考虑凌晨4点分界）
 * @returns {string} - 日期字符串，格式为 YYYY-MM-DD
 */
function getTodayDateStr() {
  // 北京时间四点等于 UTC 前一日二十点；平移后用 UTC 日历读取业务日期。
  return new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

// 进度按车另存，不重写当天账本、不下发到个人列表。进度本身不会触发炸车收证。
const RIDE_STEPS = Object.freeze({
  started: { role: 'all', label: '团购脚本启动' },
  waiting: { role: 'host', label: '开始等队员进入' },
  joining: { role: 'guest', label: '开始进入房主世界' },
  requested: { role: 'guest', label: '已点击申请加入' },
  entered: { role: 'guest', label: '已识别入场', player: true },
  lateEntered: { role: 'guest', label: '超时后识别到入场', player: true },
  playerMismatch: { role: 'guest', label: '入场后队伍编号未能复核' },
  full: { role: 'host', label: '已确认人数到齐' },
  fullRechecked: { role: 'host', label: '超时复核确认全员到齐' },
  waitTimeout: { role: 'host', label: '等待队员进入超时' },
  joinTimeout: { role: 'guest', label: '进入房主世界超时' },
  arrived: { role: 'guest', label: '已确认占位到位', player: true },
  arrivalUnknown: { role: 'guest', label: '占位路线结束，未确认到位', player: true },
  ready: { role: 'host', label: '已确认队员到位', player: true },
  readyTimeout: { role: 'host', label: '等待队员到位超时' },
  kicked: { role: 'host', label: '已确认踢出', player: true },
  cleared: { role: 'host', label: '已确认清场' },
  clearUnknown: { role: 'host', label: '未能确认清场' },
  left: { role: 'guest', label: '已检测到返回单人世界', player: true },
  holdTimeout: { role: 'guest', label: '占位等待达到 90 分钟', player: true },
  handoff: { role: 'guest', label: '客户端已接管占位', player: true },
  released: { role: 'guest', label: '收到房主清场通知', player: true },
  launchAfter: { role: 'guest', label: '已启动占位后的一条龙', player: true },
  afterFailed: { role: 'guest', label: '占位后的一条龙启动失败', player: true },
  finished: { role: 'all', label: '团购流程结束' },
  stopped: { role: 'all', label: '团购流程异常收尾' },
  interrupted: { role: 'all', label: '团购脚本中断' },
});

function progressRide(rideId) {
  if (typeof rideId !== 'string' || !/^\d{4}-\d{2}-\d{2}-.+-\d+$/.test(rideId)) return null;
  return pendingCrashRides.get(rideId)?.ride || rideRecords.find(record => record.rideId === rideId) ||
    readRideDay(path.join(rideRecordsDir, rideId.slice(0, 10) + '.json')).find(record => record.rideId === rideId);
}

const entryStages = new Set(['entered', 'lateEntered', 'arrived', 'registered', 'handoff']);

function progressKey(rideId) {
  return rideId.slice(0, 10) + '-' + crypto.createHash('sha256').update(rideId).digest('hex');
}

function sameRideStep(a, b) {
  return a.seat === b.seat && a.uid === b.uid && a.stage === b.stage &&
    (!['ready', 'kicked'].includes(a.stage) || a.player === b.player);
}

function validRideStep(item) {
  return Number.isInteger(item?.seat) && item.seat > 0 && typeof item.uid === 'string' &&
    typeof item.stage === 'string' && Number.isSafeInteger(item.at) && Number.isSafeInteger(item.receivedAt) &&
    (!entryStages.has(item.stage) || (item.seat > 1 && [2, 3, 4].includes(item.player)));
}

// 只有进度主文件读写失败时才写独立收件记录。按席位、节点保留首次时间，不能因客户端重试改为迟报。
function readEntryReceipts(rideId) {
  const file = path.join(entryReceiptDir, progressKey(rideId) + '.jsonl');
  const pending = pendingEntryReceipts.get(rideId);
  const saved = [];
  if (pending) fs.mkdirSync(entryReceiptDir, { recursive: true });
  if (!pending || fs.existsSync(file)) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (text !== undefined) {
      if (!text.endsWith('\n')) throw new Error('入场收件记录不完整');
      for (const line of text.trimEnd().split('\n')) {
        const { rideId: id, entry } = JSON.parse(line);
        if (id !== rideId || !validRideStep(entry) || !entryStages.has(entry.stage)) throw new Error('入场收件记录无效');
        saved.push(entry);
      }
    }
  }
  if (pending) {
    const extra = pending.filter(entry => !saved.some(item => sameRideStep(item, entry)));
    if (extra.length) {
      fs.appendFileSync(file, extra.map(entry => JSON.stringify({ rideId, entry }) + '\n').join(''), 'utf8');
      saved.push(...extra);
    }
    pendingEntryReceipts.delete(rideId);
  }
  return saved;
}

function flushEntryReceipts() {
  for (const id of pendingEntryReceipts.keys()) readEntryReceipts(id);
}

function readRideProgress(rideId) {
  const file = path.join(rideProgressDir, progressKey(rideId) + '.json');
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    data = { rideId, steps: [] };
  }
  if (data?.rideId !== rideId || !Array.isArray(data.steps) || !data.steps.every(validRideStep)) {
    throw new Error('团购进度格式无效');
  }
  for (const entry of readEntryReceipts(rideId)) {
    const index = data.steps.findIndex(item => sameRideStep(item, entry));
    if (index < 0) data.steps.push(entry);
    else if (entry.receivedAt < data.steps[index].receivedAt) data.steps[index] = entry;
  }
  return { file, steps: data.steps };
}

function saveRideStep(ride, seat, step, receivedAt = Date.now()) {
  const { rideId } = ride;
  const { uid, accountId } = ride.riders[seat];
  const entry = { seat: seat + 1, uid: String(uid), ...step, receivedAt };
  if (!validRideStep(entry)) throw new Error('团购进度格式无效');
  if (ride.status === 'crashed' || (ride.crashDeadline && receivedAt >= ride.crashDeadline)) entry.late = true;
  let failure;
  try {
    const { file, steps } = readRideProgress(rideId);
    if (steps.some(item => sameRideStep(item, entry))) return;
    fs.mkdirSync(rideProgressDir, { recursive: true });
    saveDataSync(file, { rideId, steps: [...steps, entry] });
  } catch (error) {
    if (!entryStages.has(entry.stage)) throw error;
    const pending = pendingEntryReceipts.get(rideId) || [];
    if (!pending.some(item => sameRideStep(item, entry))) pending.push(entry);
    pendingEntryReceipts.set(rideId, pending);
    // 备用写入也失败时保留内存记录。再次读取、定时保存和重启前都要先补写，未成功不能判缺报。
    const saved = readEntryReceipts(rideId);
    if (!saved.includes(entry)) throw error;
    failure = error;
  }
  const player = step.player ? '，游戏内 ' + step.player + 'P' : '';
  log(`团购进度：匹配席位 ${entry.seat}${player}，${step.label}，发生时间=${new Date(step.at).toISOString()}${entry.late ? '，收证结束后收到' : ''}${failure ? '，已另存入场收件记录' : ''}`,
    LOG_TYPES.RIDE, { rideId, uid, accountId });
  if (failure) throw failure;
}

function recordPlaceholderEntry(rideId, seat) {
  try {
    const ride = progressRide(rideId);
    const index = ride?.riders.findIndex(r => r.accountId === seat.accountId && String(r.uid) === seat.uid);
    if (index > 0) saveRideStep(ride, index, { stage: 'registered', player: seat.player,
      label: '服务端已登记占位', at: seat.registeredAt }, seat.registeredAt);
  } catch (error) { handleError(error, 'recordPlaceholderStep'); }
}

// 启动及清理回执由服务端记录，诊断写入失败不改变发车或重排结果。
function recordDesktopStep(rideId, uid, cleanup, success, reasonCode) {
  try {
    const ride = progressRide(rideId);
    const seat = ride?.riders.findIndex(rider => String(rider.uid) === String(uid));
    if (!(seat >= 0)) return;
    const action = cleanup ? '取消车清理' : '一条龙启动';
    const label = action + (success ? '已确认' : '失败，' + rideProblem(reasonCode));
    saveRideStep(ride, seat, { stage: cleanup ? 'cleanup' : 'launch', label, at: Date.now() });
  } catch (error) { handleError(error, 'recordDesktopStep'); }
}

function handleRideProgress(message, socket) {
  const receivedAt = Date.now();
  const { rideId, uid, stage, at, player, reportId } = message;
  const reply = (ok, text, retry) => replyReport(socket, reportId, ok, text, retry);
  try {
    const sender = requireAuthenticated(socket);
    if (!sender || sender.isAdmin || sender.connection.isMobile || !reportId || !validReportId(reportId) ||
        typeof uid !== 'string' || typeof stage !== 'string' || !Object.hasOwn(RIDE_STEPS, stage)) {
      return reply(false, '团购进度身份或节点无效');
    }
    const ride = progressRide(rideId);
    const seat = ride?.riders.findIndex(rider => rider.accountId === sender.accountId && String(rider.uid) === uid);
    if (!(seat >= 0) || !isOriginalRideAccount(ride, sender.accountId)) return reply(false, '无法验证团购进度席位');
    const rule = RIDE_STEPS[stage];
    if ((rule.role === 'host' && seat !== 0) || (rule.role === 'guest' && seat === 0) ||
        (rule.player ? ![2, 3, 4].includes(player) : player !== undefined) ||
        !Number.isSafeInteger(at) || Math.abs(at - ride.createdAt) > 24 * 60 * 60 * 1000) {
      return reply(false, '团购进度与席位、时间或队伍编号不符');
    }
    saveRideStep(ride, seat, { stage, label: rule.label, at, ...(rule.player ? { player } : {}) }, receivedAt);
    reply(true, '团购进度已记录');
  } catch (error) {
    handleError(error, 'handleRideProgress');
    reply(false, '团购进度暂未写入', true);
  }
}

function handleGetRideProgress({ rideId, requestId }, socket) {
  if (!requireAdmin(socket)) return;
  const reply = { type: 'ride-progress', rideId, requestId };
  try {
    if (!progressRide(rideId)) return socket.emit('message', { ...reply, success: false });
    const { steps } = readRideProgress(rideId);
    socket.emit('message', { ...reply, success: true, steps });
  } catch (error) {
    handleError(error, 'handleGetRideProgress');
    socket.emit('message', { ...reply, success: false });
  }
}

// 回执仅在报告落盘后确认。旧客户端继续接收原有成功/错误消息。
function replyReport(socket, reportId, success, message, retryable = false, legacyType = 'success') {
  if (!success) log(`拒绝报告：${message}`, retryable ? LOG_TYPES.ERROR : LOG_TYPES.WARN,
    { accountId: getConnectionBySocketId(socket.id)?.accountId, socketId: socket.id });
  if (reportId !== undefined) {
    socket.emit('message', { type: 'report-ack', reportId, success, retryable, message });
  } else {
    socket.emit('message', { type: success ? legacyType : 'error', message });
  }
}

function validReportId(id) {
  return id === undefined || (typeof id === 'string' && id.length > 0 && id.length <= 160);
}

function loadGainReportKeys() {
  for (const file of fs.readdirSync(gainRecordsDir)) {
    if (!/^\d{4}-\d{2}-\d{2}\.json$/.test(file)) continue;
    const records = getOrCreateGainRecords(file.slice(0, -5));
    for (const [id, items] of Object.entries(records)) {
      for (const item of items) {
        if (typeof item?.reportId === 'string') gainReportKeys.add(JSON.stringify([id, item.reportId]));
      }
    }
  }
}

function handleReportGain(message, socket) {
  const { reportId, gameAccount } = message;
  const reply = (ok, reason, retry) => replyReport(socket, reportId, ok, reason, retry, 'gain-reported');
  try {
    const sender = requireAuthenticated(socket);
    if (!sender || sender.isAdmin || (message.accountId && message.accountId !== sender.accountId)) {
      return reply(false, '无权上报收益');
    }
    if (!validReportId(reportId) || typeof gameAccount !== 'string' || !gameAccount || gameAccount.length > 128) {
      return reply(false, '收益报告参数无效');
    }
    const key = JSON.stringify([sender.accountId, reportId]);
    if (reportId && gainReportKeys.has(key)) return reply(true, '收益已记录');
    const gain = { gameAccount, reportedAt: Date.now(), reportId };
    for (const field of ['expGain', 'moraGain']) {
      const value = message[field];
      if (Number.isSafeInteger(value) && value >= 0 && value <= 150000) gain[field] = value;
    }
    if (gain.expGain === undefined && gain.moraGain === undefined) return reply(false, '缺少有效的收益数值');
    const date = getTodayDateStr();
    const records = getOrCreateGainRecords(date);
    if (!Object.hasOwn(records, sender.accountId)) Object.defineProperty(records, sender.accountId, { value: [], enumerable: true });
    records[sender.accountId].push(gain);
    saveDataSync(path.join(gainRecordsDir, date + '.json'), records);
    if (reportId) gainReportKeys.add(key);
    log(`收益已记录：${date}，经验=${gain.expGain ?? '未识别'}，摩拉=${gain.moraGain ?? '未识别'}`,
      LOG_TYPES.INFO, { accountId: sender.accountId, rideId: message.rideIdentifier });
    reply(true, '收益报告成功');
    cleanupOldRecords(gainRecordsDir, 42);
  } catch (error) {
    handleError(error, 'handleReportGain');
    reply(false, '收益记录写入失败', true);
  }
}

/**
 * 处理炸车报告
 * @param {Object} message - 炸车报告消息
 * @param {Object} message.crashInfo - 炸车信息
 * @param {string} [message.rideIdentifier] - 发车标识
 * @param {Object} socket - Socket.io连接对象
 * @example
 * // 处理炸车报告
 * handleReportCrash({ crashInfo: {...}, rideIdentifier: '2024-01-01-大澡堂-1' }, socket);
 */
function restoreCrashWindow(ride, firstReportSequence = 0) {
  const pending = { ride, reports: ride.pendingCrashReports, firstReportSequence };
  pendingCrashRides.set(ride.rideId, pending);
  pending.timeoutId = timerManager.setTimeout(() => processCrashReports(ride.rideId),
    Math.max(0, ride.crashDeadline - Date.now()));
}

function handleReportCrash(message, socket) {
  const { reportId } = message;
  const reply = (ok, reason, retry) => replyReport(socket, reportId, ok, reason, retry);
  try {
    const sender = requireAuthenticated(socket);
    if (!sender || sender.isAdmin || !validReportId(reportId)) return reply(false, '炸车报告身份或编号无效');
    const body = message.crashInfo?.crashInfo || message.crashInfo;
    const rideId = message.rideIdentifier || message.crashInfo?.rideIdentifier;
    if (message.rideIdentifier && message.crashInfo?.rideIdentifier && message.rideIdentifier !== message.crashInfo.rideIdentifier) {
      return reply(false, '炸车报告车次不一致');
    }
    const pending = pendingCrashRides.get(rideId);
    let ride = pending?.ride || rideRecords.find(record => record.rideId === rideId);
    // 历史车可能已从缓存淘汰。账本已提交但日文件尚未补写时，以账本中的车次为准。
    if (!ride && typeof rideId === 'string') {
      const anchor = Object.values(userAccounts).find(account => Object.hasOwn(account.pendingRideWrites || {}, rideId));
      ride = anchor?.pendingRideWrites[rideId].ride;
    }
    if (!ride && typeof rideId === 'string' && /^\d{4}-\d{2}-\d{2}-/.test(rideId)) {
      const day = readRideDay(path.join(rideRecordsDir, rideId.slice(0, 10) + '.json'));
      ride = day.find(record => record.rideId === rideId);
    }
    if (!ride || !body) return reply(false, '未找到可上报的车次');
    const owned = ride.riders.filter(seat => seat.accountId === sender.accountId && isOriginalRideAccount(ride, seat.accountId));
    const uid = String(body.reporter?.uid ?? (owned.length === 1 ? owned[0].uid : ''));
    if (!owned.some(seat => String(seat.uid) === uid)) return reply(false, '无法验证报告席位');
    if (ride.status === 'crashed' || ride.crashReports?.length) return reply(true, '该车次已处理');
    if (ride.jar) return reply(false, '盗罐仅接受本车入场报告');
    if (!(ride.charged || (ride.charged === undefined && ride.status === 'completed'))) {
      return reply(false, '该车次没有已结算的发车记录');
    }
    const isHost = uid === String(ride.riders[0].uid);
    const type = body.crashType;
    const isHostReport = type === 'waitForExpectedPlayers' || type === '房主超时未等到预期人数';
    if ((isHost && !isHostReport) || (!isHost && type !== 'playerTimeoutEnterWorld')) {
      return reply(false, '报告类型与参车席位不符');
    }
    if (pending?.reports.some(r => String(r.uid) === uid)) return reply(true, '此席位报告已记录');
    if (pending && Date.now() >= ride.crashDeadline) {
      timerManager.clearTimeout(pending.timeoutId);
      processCrashReports(rideId);
      return reply(true, '本次收证已结束');
    }
    const guests = ride.riders.slice(1);
    const report = { accountId: sender.accountId, uid, crashType: type, reportId, reportedAt: Date.now() };
    if (isHost) {
      const ids = new Set(guests.map(seat => String(seat.uid)));
      // 旧版按匹配到的名称推测缺席名单，不能据此追责。
      const readUids = list => body.evidenceVersion === 2 && Array.isArray(list) && list.length <= guests.length &&
        list.every(id => typeof id === 'string' || Number.isSafeInteger(id)) ? list.map(String) : null;
      const entered = readUids(body.enteredUids);
      const missing = readUids(body.missingUids);
      if (Array.isArray(entered) && entered.length > 0 && new Set(entered).size === entered.length &&
          entered.every(id => ids.has(id))) report.enteredUids = entered;
      if (report.enteredUids && Array.isArray(missing)) {
        const union = [...entered, ...missing];
        if (union.length === ids.size && new Set(union).size === ids.size && union.every(id => ids.has(id))) {
          report.missingUids = missing;
        }
      }
    }
    const reports = [...(pending?.reports || []), report];
    const patch = { pendingCrashReports: reports, crashDeadline: ride.crashDeadline || Date.now() + 120000 };
    saveRideRecord(ride, patch);
    Object.assign(ride, patch);
    if (pending) pending.reports = reports;
    else restoreCrashWindow(ride, ++crashReportSequence);
    log(`炸车报告已记录：${type}，已入场=${report.enteredUids?.join('/') || '未确认'}，缺席=${report.missingUids ? report.missingUids.join('/') || '无' : '未确认'}，收证截止=${new Date(patch.crashDeadline).toISOString()}`,
      LOG_TYPES.RIDE, { rideId, uid, accountId: sender.accountId });
    reply(true, '炸车报告已记录');
  } catch (error) {
    handleError(error, 'handleReportCrash');
    reply(false, '炸车报告写入失败', true);
  }
}

// 账户删除后同名重新注册，旧车次不能向新账户追补积分或累计责任。
function isOriginalRideAccount(ride, accountId) {
  const account = userAccounts[accountId];
  return account && (!account.registeredAt || account.registeredAt <= ride.createdAt);
}

// 只认本车、本人且在收证截止前收到的入场或占位确认。游戏 P 位不能反推匹配席位。
function hasConfirmedEntry(ride, index) {
  const { uid, accountId } = ride.riders[index];
  if (ride.jar) return ride.jar.entered[uid]?.at < ride.crashDeadline;
  const registered = placeholderRides.get(ride.rideId)?.seats[index];
  if (registered?.uid === String(uid) && registered.accountId === accountId && registered.player > 1 &&
      registered.registeredAt < ride.crashDeadline) return true;
  const { steps } = readRideProgress(ride.rideId);
  if (steps.some(step => String(ride.riders[step.seat - 1]?.uid) !== step.uid)) {
    throw new Error('团购进度与匹配席位不符');
  }
  return steps.some(step => step.seat === index + 1 && step.uid === String(uid) &&
    !step.late && step.receivedAt < ride.crashDeadline &&
    entryStages.has(step.stage));
}

function determineFaultUids(ride, reports) {
  const [host, ...guests] = ride.riders;
  const hostReport = reports.find(report => String(report.uid) === String(host.uid));
  if (Array.isArray(hostReport?.missingUids)) return new Set(hostReport.missingUids.map(String));
  // 房主未能确认缺席名单时，已核实入场的席位排除；其余使用队员各自的入场失败报告。
  const entered = new Set((hostReport?.enteredUids || []).map(String));
  const failed = new Set(reports.filter(r => r.crashType === 'playerTimeoutEnterWorld' && !entered.has(String(r.uid))).map(r => String(r.uid)));
  if (guests.length && guests.every(seat => failed.has(String(seat.uid)))) return new Set([String(host.uid)]);
  if (!hostReport && guests.length === 3 && failed.size === 2) {
    const silent = guests.filter(seat => !failed.has(String(seat.uid)));
    if (silent.length === 1 && !reports.some(report => String(report.uid) === String(silent[0].uid)) &&
        !hasConfirmedEntry(ride, ride.riders.indexOf(silent[0]))) {
      return new Set([String(host.uid), String(silent[0].uid)]);
    }
  }
  return failed;
}

/**
 * 处理炸车报告，确定过错方
 * @param {string} rideKey - 发车标识
 */
function processCrashReports(rideKey) {
  const pending = pendingCrashRides.get(rideKey);
  if (!pending) return;
  const { ride, reports: rideReports, firstReportSequence } = pending;
  try {
    const atFaultUids = determineFaultUids(ride, rideReports);
    const crashVerdict = {
      status: atFaultUids.size ? 'attributed' : 'unresolved',
      atFaultUids: Array.from(atFaultUids),
      reason: 'insufficient-evidence',
      decidedAt: Date.now()
    };
    if (atFaultUids.size) {
      const host = ride.riders[0];
      const hostReport = rideReports.find(report => String(report.uid) === String(host.uid));
      if (Array.isArray(hostReport?.missingUids)) crashVerdict.reason = 'verified-missing';
      else if (atFaultUids.has(String(host.uid))) {
        crashVerdict.reason = atFaultUids.size === 2 ? 'host-and-unreported-guest' : 'all-guests-failed';
      } else crashVerdict.reason = 'reported-failures';
    }

    // 记录炸车信息日志
    const atFaultUsers = Array.from(atFaultUids).map(uid => {
      const rider = ride.riders.find(r => String(r.uid) === uid);
      return rider ? `${rider.username} (${uid})` : uid;
    });

    // 回退发车时的积分变动并执行补偿
    const updatedAccounts = Object.create(null);
    const participants = new Set(ride.riders.map(rider => rider.accountId).filter(id => isOriginalRideAccount(ride, id)));
    for (const accountId of participants) {
      updatedAccounts[accountId] = { ...userAccounts[accountId] };
    }

    const pointChanges = [];
    function adjustPoints(accountId, change, kind) {
      if (!participants.has(accountId)) return;
      pointChanges.push(applyPointChange(updatedAccounts[accountId], kind, change, { accountId }));
    }

    // 旧版仅已完成的车次可按当时的基础计费规则还原；首程奖励保留。
    const basePoints = ride.basePoints ?? (ride.charged === undefined && ride.status === 'completed'
      ? basePointDeltas(ride.riders) : {});
    for (const [id, base] of Object.entries(basePoints)) {
      adjustPoints(id, -base, 'refund');
    }

    // 3. 过错方补偿：过错方-6分，其余人+2分，每个账户只处理一次。
    const atFaultAccountIds = new Set();
    for (const uid of atFaultUids) {
      const rider = ride.riders.find(rider => String(rider.uid) === uid);
      if (rider?.accountId) atFaultAccountIds.add(rider.accountId);
    }
    for (const accountId of participants) {
      if (!atFaultAccountIds.size) break;
      if (atFaultAccountIds.has(accountId)) {
        adjustPoints(accountId, -6, 'penalty');
      } else {
        adjustPoints(accountId, 2, 'compensation');
      }
    }

    const countsToCommit = new Map();
    const newlyFrozen = [];
    if (currentProcessRideIds.has(ride.rideId)) {
      for (const accountId of atFaultAccountIds) {
        const account = userAccounts[accountId];
        if (!participants.has(accountId) || account.isFrozen) continue;
        const state = crashFreezeState.get(account) || { count: 0, ignoredThrough: 0 };
        if (firstReportSequence <= state.ignoredThrough) continue;

        const count = state.count + 1;
        const rides = [...(state.rides || []), { rideId: ride.rideId, createdAt: ride.createdAt }];
        countsToCommit.set(account, { count, ignoredThrough: state.ignoredThrough, rides });
        if (count >= (account.safe ? 100 : 2)) {
          updatedAccounts[accountId].isFrozen = true;
          // 只为本次自动冻结签发标识。旧数据和管理员冻结无法自助解除。
          updatedAccounts[accountId].autoFreeze = { id: crypto.randomUUID(), frozenAt: Date.now(), rides };
          newlyFrozen.push(accountId);
        }
      }
    }

    // 判责结论、积分和自动冻结一起落盘。写入失败时保留待判车次，重试不会重复计数或扣分。
    commitRidePoints(ride, { status: 'crashed', crashReports: rideReports, crashVerdict,
      ...(ride.jar ? { jar: { ...ride.jar, settlement: 'crashed' } } : {}),
      pointEntries: [...(ride.pointEntries || []), ...pointChanges],
      pendingCrashReports: [], crashDeadline: null }, updatedAccounts);
    for (const [account, state] of countsToCommit) {
      crashFreezeState.set(account, state);
    }
    pendingCrashRides.delete(rideKey);

    log(`炸车处理结果: 发车ID ${ride.rideId}, 过错方: ${atFaultUsers.length ? atFaultUsers.join(', ') : '证据不足，无法确定'}，依据=${crashVerdict.reason}`,
      LOG_TYPES.RIDE, { rideId: ride.rideId });
    const reasons = { refund: '炸车退还原基础积分', penalty: '炸车补偿：过错方扣分', compensation: '炸车补偿：非过错方加分' };
    for (const { accountId, before, after, kind } of pointChanges) {
      logPointsChange(accountId, before, after, reasons[kind], ride);
    }
    for (const accountId of participants) {
      const state = countsToCommit.get(userAccounts[accountId]);
      if (state) log(`有责炸车计数：本轮累计=${state.count}`, LOG_TYPES.RIDE, { rideId: rideKey, accountId });
      sendAccountState(accountId);
    }
    for (const accountId of newlyFrozen) {
      const { count } = crashFreezeState.get(userAccounts[accountId]);
      log(`自动冻结账户: ${accountId}，本轮累计 ${count} 次有责炸车`, LOG_TYPES.ADMIN, { accountId, rideId: rideKey, crashCount: count });
      offlineFrozenAccount(accountId);
    }
  } catch (error) {
    // 进度损坏或暂时不可读不能按缺报处理。沿用原收证截止时间，重试只保留一个定时器。
    if (pendingCrashRides.get(rideKey) === pending && ride.status !== 'crashed') {
      timerManager.clearTimeout(pending.timeoutId);
      pending.timeoutId = timerManager.setTimeout(() => processCrashReports(rideKey), 2 * 60 * 1000);
    }
    handleError(error, 'processCrashReports');
  }
}

// -------------------- 房间状态查询 --------------------
/**
 * 处理获取房间状态（只返回在线用户）
 * @param {Object} socket - Socket.io连接对象
 * @returns {void}
 * @example
 * // 处理获取房间状态
 * handleGetRoomsStatus(socket);
 */
function handleGetRoomsStatus(socket) {
  // 构建按房间分组的用户列表（只包含在线用户）
  const roomsStatus = {};

  // 获取socket对应的用户信息
  const socketData = getConnectionBySocketId(socket.id);
  const userAccountId = socketData ? socketData.accountId : null;
  const isAdmin = socketData ? socketData.isAdmin : false;
  const userRooms = userAccountId && userAccounts[userAccountId] ? userAccounts[userAccountId].rooms : [];

  // 遍历所有房间，包括空房间
  rooms.forEach(room => {
    const roomName = room.name;

    // 检查用户是否有权限查看该房间
    if (!isAdmin && !userRooms.includes(roomName)) {
      return; // 跳过用户没有权限的房间
    }

    const roomData = roomUsers.get(roomName);
    const onlineUsers = [];

    if (roomData) {
      // 获取该房间所有在线用户
      roomData.users.forEach(item => {
        // 查找该用户的连接信息，获取 connectionId
        let connectionId = '连接';
        if (item.socketId) {
          const connData = getConnectionByAccountIdAndSocketId(item.accountId, item.socketId);
          if (connData) {
            connectionId = connData.connectionId || '连接';
          }
        }
        
        // 验证用户数据完整性
        if (item.username && item.uid) {
          onlineUsers.push({
            accountId: item.accountId,
            username: item.username,
            uid: item.uid,
            notHost: item.notHost,
            ...Jar.identity(item),
            connectionId: connectionId
          });
        } else {
          // 记录不完整的用户数据
          log(`发现不完整的用户数据，跳过`, LOG_TYPES.ERROR, { 
            username: item.username || 'undefined', 
            uid: item.uid || 'undefined',
            accountId: item.accountId || 'undefined',
            room: roomName 
          });
        }
      });
    }

    // 即使没有在线用户，也包含该房间，并添加房间属性
    roomsStatus[roomName] = {
      users: onlineUsers,
      ...jarRoomStatus(room, roomData),
      mode: room.mode,
      count: room.count
    };
  });

  // 私有排队列表的范围及字段与主动推送一致，房间概览仍由 roomsStatus 提供。
  const allOnlineItems = socketData ? collectUserOnlineItems(userAccountId, socket.id) : [];

  socket.emit('message', {
    type: 'rooms-status',
    data: roomsStatus,
    allOnlineItems,
    ...(socketData?.connection?.isMobile ? { pendingRequeues: mobileRequeueItems(userAccountId) } : {})
  });
  log(`发送房间状态给客户端，包含 ${Object.keys(roomsStatus).length} 个房间，${allOnlineItems.length} 个在线用户`, LOG_TYPES.DEBUG);
}

/**
 * 发送更新后的房间状态给所有客户端
 * @returns {void}
 * @example
 * // 发送房间状态给所有客户端
 * sendRoomsStatusToAll();
 */
function sendRoomsStatusToAll() {
  const jarStatuses = new Map(rooms.filter(Jar.isJar).map(room => [room, jarRoomStatus(room, roomUsers.get(room.name))]));
  // 向活跃的客户端发送房间状态和已上线用户信息
  for (const connData of getAllConnections()) {
    const socketId = connData.socketId;
    const socket = io.sockets.sockets.get(socketId);
    if (socket) {
      // 为该socket构建房间状态数据（只包含在线用户）
      const roomsStatus = {};
      const isAdmin = connData.isAdmin;
      const userAccountId = connData.accountId;
      const userRooms = userAccountId && userAccounts[userAccountId] ? userAccounts[userAccountId].rooms : [];

      // 遍历所有房间，包括空房间
      rooms.forEach(room => {
        const roomName = room.name;

        // 检查用户是否有权限查看该房间
        if (!isAdmin && !userRooms.includes(roomName)) {
          return; // 跳过用户没有权限的房间
        }

        const roomData = roomUsers.get(roomName);
        const onlineUsers = [];

        if (roomData) {
          // 获取该房间所有在线用户
          roomData.users.forEach(item => {
            // 查找该用户的连接信息，获取 connectionId
            let connectionId = '连接';
            if (item.socketId) {
              const connData = getConnectionByAccountIdAndSocketId(item.accountId, item.socketId);
              if (connData) {
                connectionId = connData.connectionId || '连接';
              }
            }
            
            onlineUsers.push({
              accountId: item.accountId,
              username: item.username,
              uid: item.uid,
              notHost: item.notHost,
              ...Jar.identity(item),
              connectionId: connectionId
            });
          });
        }

        // 即使没有在线用户，也包含该房间，并添加房间属性
        roomsStatus[roomName] = {
          users: onlineUsers,
          ...jarStatuses.get(room),
          mode: room.mode,
          count: room.count
        };
      });

      // 为该socket收集其账户的所有上线信息
      const allOnlineItems = collectUserOnlineItems(connData.accountId, socketId);

      socket.emit('message', {
        type: 'rooms-status',
        data: roomsStatus,
        allOnlineItems,
        ...(connData.isMobile ? { pendingRequeues: mobileRequeueItems(connData.accountId) } : {})
      });
    }
  }

  log('发送房间状态给活跃客户端', LOG_TYPES.DEBUG);
}

/**
 * 处理获取积分排行榜
 * @param {Object} socket - Socket.io连接对象
 * @returns {void}
 * @example
 * // 处理获取积分排行榜
 * handleGetPointsRanking(socket);
 */
function handleGetPointsRanking(socket) {
  // 从userAccounts中获取所有用户的积分
  const ranking = Object.entries(userAccounts)
    .map(([accountId, account]) => ({
      accountId: accountId,
      points: account.points || 0,
      lastRide: account.lastRide || null
    }))
    .sort((a, b) => b.points - a.points); // 按积分从高到低排序

  // 发送排行榜数据给客户端
  socket.emit('message', {
    type: 'points-ranking',
    data: ranking
  });

  log(`发送积分排行榜数据给客户端，包含 ${ranking.length} 个用户`, LOG_TYPES.DEBUG);
}

/**
 * 处理获取用户发车记录
 * @param {Object} message - 获取发车记录消息
 * @param {string} message.accountId - 用户账户ID
 * @param {Object} socket - Socket.io连接对象
 */
function handleGetMyRideRecords(message, socket) {
  const socketData = requireAuthenticated(socket);
  if (!socketData) return;
  const requestedAccountId = message.accountId;
  const accountId = socketData.isAdmin ? requestedAccountId : socketData.accountId;

  if (!accountId || (!socketData.isAdmin && requestedAccountId && requestedAccountId !== socketData.accountId)) {
    emitSocketError(socket, '无权查询其他账户的发车记录');
    return;
  }

  // 用户端只返回当前账号的流水，不能随车次下发其他人的余额。
  const myRecords = rideRecords.filter(record =>
    isOriginalRideAccount(record, accountId) && record.riders?.some(rider => rider.accountId === accountId)
  ).map(({ pointEntries = [], jar, ...record }) => ({
    ...record,
    ...Jar.detail(jar, record.riders, accountId),
    myPointChanges: socketData.isAdmin ? [] : myPointChanges(pointEntries, accountId)
  }));

  // 按时间倒序排列（最新的在前）
  myRecords.sort((a, b) => b.createdAt - a.createdAt);

  socket.emit('message', {
    type: 'my-ride-records',
    accountId,
    success: true,
    data: myRecords
  });

  log(`发送发车记录给用户 ${accountId}，共 ${myRecords.length} 条记录`, LOG_TYPES.DEBUG);
}

/**
 * 处理编辑用户积分
 * @param {Object} message - 编辑积分消息
 * @param {string} message.accountId - 用户账户ID
 * @param {number} message.pointsChange - 积分变动值
 * @param {Object} socket - Socket.io连接对象
 * @returns {Promise<void>}
 * @example
 * // 处理编辑用户积分
 * await handleEditUserPoints({ accountId: 'user123', pointsChange: 10 }, socket);
 */
async function handleEditUserPoints(message, socket) {
  const { accountId, pointsChange } = message;

  if (!requireAdmin(socket)) return;

  // 验证参数
  if (!accountId || typeof pointsChange !== 'number' || !Number.isFinite(pointsChange)) {
    socket.emit('message', {
      type: 'error',
      message: '缺少必要参数'
    });
    return;
  }

  // 检查用户是否存在
  if (!userAccounts[accountId]) {
    socket.emit('message', {
      type: 'error',
      message: '用户不存在'
    });
    return;
  }

  const { operationId } = message;
  if (typeof operationId !== 'string' || !/^[a-zA-Z0-9_-]{12,96}$/.test(operationId)) {
    return emitSocketError(socket, '请刷新管理页面后重新确认调分操作');
  }
  const account = userAccounts[accountId];
  const oldPoints = account.points || 0;
  const receipts = account.pointAdjustments || {};
  if (Object.hasOwn(receipts, operationId)) {
    const saved = receipts[operationId];
    if ((typeof saved === 'number' ? saved : saved.change) !== pointsChange) return emitSocketError(socket, '该操作编号已用于其他调分');
    socket.emit('message', { type: 'success', operationId, message: '该次积分操作已完成' });
    return;
  }
  const updated = { ...account };
  const entry = applyPointChange(updated, 'admin', pointsChange, { change: pointsChange });
  updated.pointAdjustments = { ...receipts, [operationId]: entry };
  saveDataSync(USER_ACCOUNTS_FILE, { ...userAccounts, [accountId]: updated });
  Object.assign(account, updated);

  // 发送成功响应
  socket.emit('message', {
    type: 'success',
    operationId,
    message: `用户 ${accountId} 的积分已更新，从 ${oldPoints} 变为 ${account.points}`
  });

  logPointsChange(accountId, oldPoints, account.points, `管理调分，操作编号=${operationId}，管理员=${getConnectionBySocketId(socket.id).accountId}`);
  sendAccountState(accountId);
}











/**
 * 处理获取所有账户
 * @param {Object} socket - Socket.io连接对象
 * @returns {void}
 * @example
 * // 处理获取所有账户
 * handleGetAllAccounts(socket);
 */
function handleGetAllAccounts(socket) {
  // 检查是否已登录且是管理员
  const socketData = getConnectionBySocketId(socket.id);
  if (!socketData || !socketData.isAdmin) {
    socket.emit('message', {
      type: 'error',
      message: '权限不足'
    });
    return;
  }

  const accounts = Object.fromEntries(Object.entries(userAccounts).map(([accountId, account]) => [
    accountId,
    {
      username: account.username,
      isAdmin: Boolean(account.isAdmin),
      isFrozen: Boolean(account.isFrozen),
      lastRide: account.lastRide
    }
  ]));

  socket.emit('message', {
    type: 'all-accounts',
    data: accounts
  });
  log('发送所有用户列表给管理员', LOG_TYPES.DEBUG);
}

/**
 * 处理更新房间权限
 * @param {Object} data - 更新权限数据
 * @param {string} data.accountId - 用户账户ID
 * @param {string} data.room - 房间名称
 * @param {boolean} data.isGranted - 是否授予权限
 * @param {Object} socket - Socket.io连接对象
 * @returns {Promise<void>}
 * @example
 * // 处理更新房间权限
 * await handleUpdateRoomPermission({ accountId: 'user123', room: '大澡堂', isGranted: true }, socket);
 */
async function handleUpdateRoomPermission(data, socket) {
  // 检查是否已登录且是管理员
  const socketData = getConnectionBySocketId(socket.id);
  if (!socketData || !socketData.isAdmin) {
    socket.emit('message', {
      type: 'error',
      message: '权限不足'
    });
    return;
  }

  const { accountId, room, isGranted } = data;

  if (!accountId || !room || typeof isGranted !== 'boolean') {
    socket.emit('message', {
      type: 'error',
      message: '参数不足'
    });
    return;
  }

  if (!userAccounts[accountId]) {
    socket.emit('message', {
      type: 'error',
      message: '用户不存在'
    });
    return;
  }

  if (room === '大澡堂') {
    socket.emit('message', {
      type: 'error',
      message: '大澡堂权限不能修改'
    });
    return;
  }

  if (!rooms.some(r => r.name === room)) {
    socket.emit('message', {
      type: 'error',
      message: '房间不存在'
    });
    return;
  }

  const account = userAccounts[accountId];
  const currentRooms = Array.isArray(account.rooms) ? account.rooms : [];
  const roomIndex = currentRooms.indexOf(room);
  const currentlyGranted = roomIndex !== -1;
  if (isGranted === currentlyGranted) {
    emitSocketError(socket, isGranted ? '用户已拥有该房间权限' : '用户没有该房间权限');
    return;
  }

  const updatedRooms = [...currentRooms];
  if (isGranted) {
    updatedRooms.push(room);
  } else {
    updatedRooms.splice(roomIndex, 1);
  }

  saveDataSync(USER_ACCOUNTS_FILE, { ...userAccounts, [accountId]: { ...account, rooms: updatedRooms } });
  account.rooms = updatedRooms;
  if (!isGranted) {
    RideManager.stopPendingQueues(seat => seat.accountId === accountId, '房间权限已移除', room);
    for (const [uid, pending] of RideManager.pendingOnlineRequests) {
      if (pending.accountId !== accountId) continue;
      pending.byRoom.delete(room);
      if (!pending.byRoom.size) RideManager.pendingOnlineRequests.delete(uid);
    }
    for (const [rideId, ride] of RideManager.activeRides) {
      ride.removedUsersCache = ride.removedUsersCache.filter(item => item.user.accountId !== accountId || item.originalRoom !== room);
      if (ride.roomName === room && !ride.record.charged && ride.riders.some(seat => seat.accountId === accountId)) {
        RideManager.handleRideCancel(rideId, '参车账户房间权限已移除');
      }
    }
    const queued = roomUsers.get(room)?.users.filter(item => item.accountId === accountId) || [];
    for (const item of queued) {
      handleUserOffline({ room, uid: item.uid, operatorAccountId: accountId, reason: '房间权限已移除' }, null);
    }
  }
  socket.emit('message', {
    type: 'permission-updated',
    accountId,
    room,
    isGranted,
    message: isGranted ? '房间权限已添加' : '房间权限已移除'
  });
  resetDataChangeTimer();
  log(`更新用户 ${accountId} 的房间 ${room} 权限为 ${isGranted}`, LOG_TYPES.ADMIN);
}

/**
 * 处理获取所有房间
 * @param {Object} socket - Socket.io连接对象
 * @returns {void}
 * @example
 * // 处理获取所有房间
 * handleGetAllRooms(socket);
 */
function handleGetAllRooms(socket) {
  // 返回房间名称数组，与现有前端代码兼容
  const roomNames = rooms.map(room => room.name);
  socket.emit('message', {
    type: 'all-rooms',
    data: roomNames
  });
  log('发送所有房间列表给客户端', LOG_TYPES.DEBUG);
}

/**
 * 处理切换用户状态（强制下线）
 * @param {Object} data - 切换用户状态数据
 * @param {string} data.uid - 用户UID
 * @param {string} data.roomName - 房间名称
 * @param {Object} socket - Socket.io连接对象
 * @returns {void}
 * @example
 * // 处理强制用户下线
 * handleToggleUserStatus({ uid: '123456', roomName: '大澡堂' }, socket);
 */
function handleToggleUserStatus(data, socket) {
  // 检查是否已登录且是管理员
  const socketData = getConnectionBySocketId(socket.id);
  if (!socketData || !socketData.isAdmin) {
    socket.emit('message', {
      type: 'error',
      message: '权限不足'
    });
    return;
  }

  const { uid, roomName } = data;

  if (!uid || !roomName) {
    socket.emit('message', {
      type: 'error',
      message: '参数不足'
    });
    return;
  }

  if (!roomUsers.has(roomName)) {
    socket.emit('message', {
      type: 'error',
      message: '房间不存在'
    });
    return;
  }

  // 查找用户所在的账户
  let targetAccountId = null;
  const room = roomUsers.get(roomName);
  if (room) {
    const userItem = room.users.find(item => item.uid === uid);
    if (userItem) {
      targetAccountId = userItem.accountId;
    }
  }

  if (!targetAccountId) {
    socket.emit('message', {
      type: 'error',
      message: '用户不存在'
    });
    return;
  }

  // 调用下线函数，管理员可以下线任何用户
  handleUserOffline({
    type: 'user-offline',
    uid: uid,
    room: roomName,
    operatorAccountId: targetAccountId,
    reason: '管理员强制下线'
  }, socket);

  log(`管理员强制下线用户 ${uid} 在房间 ${roomName}`, LOG_TYPES.ADMIN);
}

























// ==================== 11. 服务器初始化和配置 ====================
const app = express();
const server = http.createServer(app);

// 添加CORS配置
const io = socketIO(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST']
  },
  pingTimeout: 60000,
  pingInterval: 25000,
  transports: ['websocket', 'polling']
});


// 定时器管理器 - 防止定时器泄漏
const timerManager = {
  timers: new Set(),

  setTimeout(callback, delay, ...args) {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      Promise.resolve().then(() => callback(...args)).catch(error => {
        handleError(error, 'timerCallback');
      });
    }, delay, ...args);
    this.timers.add(timer);
    return timer;
  },

  setInterval(callback, interval, ...args) {
    const timer = setInterval(() => {
      Promise.resolve().then(() => callback(...args)).catch(error => {
        handleError(error, 'intervalCallback');
      });
    }, interval, ...args);
    this.timers.add(timer);
    return timer;
  },

  clearTimeout(timer) {
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(timer);
    }
  },

  clearInterval(timer) {
    if (timer) {
      clearInterval(timer);
      this.timers.delete(timer);
    }
  },

  clearAll() {
    const count = this.timers.size;
    this.timers.forEach(timer => {
      clearTimeout(timer);
      clearInterval(timer);
    });
    this.timers.clear();
    if (count > 0) {
      log(`已清理 ${count} 个定时器`, LOG_TYPES.TIMER, { count: count });
    }
  },

  size() {
    return this.timers.size;
  }
};

/**
 * 重置数据变化计时器
 * @example
 * // 重置数据变化计时器
 * resetDataChangeTimer();
 */


// 房间用户管理：{ roomName: { mode: string, count: number, users: Array<{ username, uid, socketId, accountId, notHost }> } }
// roomUsers: roomName -> { mode, count, users[] }
// userConnections: accountId -> { userInfo, connections: [{ socketId, roomName, username, uid }] }
// adminConnections: accountId -> { adminInfo, connections: [{ socketId, roomName }] }
// rideRecords: 存储每次发车的信息
// pendingCrashRides: 按车次暂存判责所需的报告及定时器

// 启动服务器
async function startServer() {
  try {
    // 初始化数据
    await initData();

    // 初始化房间用户
    await initRoomUsers();

    await loadPlaceholderRides();
    for (const account of Object.values(userAccounts)) flushAccountRideWrites(account);
    loadRideRecords();
    Jar.load();
    Jar.tick();
    timerManager.setInterval(Jar.tick, 1000);
    for (const [id, state] of placeholderRides) {
      for (const seat of state.seats) if (seat.player > 1) recordPlaceholderEntry(id, seat);
    }

    // 输出服务端版本号
    log(`当前服务端版本号为: ${SERVER_VERSION}`, LOG_TYPES.INFO);

    log('服务器初始化完成，开始监听端口...', LOG_TYPES.INFO);
  } catch (error) {
    handleError(error, 'startServer');
    throw error;
  }
}

// 清除60天前的日志和发车记录文件
function cleanupOldFiles() {
  try {
    const sixtyDaysAgo = getBeijingTime();
    sixtyDaysAgo.setDate(sixtyDaysAgo.getDate() - 60);
    const cutoffTime = sixtyDaysAgo.getTime();

    log(`开始清理60天前的文件，截止时间: ${sixtyDaysAgo.toLocaleString()}`, LOG_TYPES.CLEANUP, { cutoff: sixtyDaysAgo.toLocaleString() });

    // 清理日志文件
    if (fs.existsSync(logDir)) {
      const logFiles = fs.readdirSync(logDir).filter(file => file.endsWith('.log'));
      let deletedLogFiles = 0;

      logFiles.forEach(file => {
        const filePath = path.join(logDir, file);
        const stats = fs.statSync(filePath);
        if (stats.mtime.getTime() < cutoffTime) {
          fs.unlinkSync(filePath);
          deletedLogFiles++;
          log(`删除60天前的日志文件: ${file}`, LOG_TYPES.CLEANUP, { file: file });
        }
      });

      if (deletedLogFiles > 0) {
        log(`已删除 ${deletedLogFiles} 个60天前的日志文件`, LOG_TYPES.CLEANUP, { count: deletedLogFiles });
      }
    }

    // 清理发车记录文件
    if (fs.existsSync(rideRecordsDir)) {
      const rideFiles = fs.readdirSync(rideRecordsDir).filter(file => file.endsWith('.json'));
      let deletedRideFiles = 0;

      rideFiles.forEach(file => {
        const filePath = path.join(rideRecordsDir, file);
        const stats = fs.statSync(filePath);
        if (stats.mtime.getTime() < cutoffTime) {
          fs.unlinkSync(filePath);
          deletedRideFiles++;
          log(`删除60天前的发车记录文件: ${file}`, LOG_TYPES.CLEANUP, { file: file });
        }
      });

      if (deletedRideFiles > 0) {
        log(`已删除 ${deletedRideFiles} 个60天前的发车记录文件`, LOG_TYPES.CLEANUP, { count: deletedRideFiles });
      }
    }

    log('文件清理完成', LOG_TYPES.CLEANUP);
  } catch (error) {
    handleError(error, 'cleanupOldFiles');
  }
}


// 添加每天凌晨4点自动下线所有用户的定时任务
function setupDailyOfflineTask() {
  // 每天凌晨4点执行
  const scheduleTime = { hour: 4, minute: 0 };

  // 定期清理过期数据的定时器（每5分钟执行一次）
  let cleanupTimer = null;

  function startPeriodicCleanup() {
    if (cleanupTimer) {
      clearInterval(cleanupTimer);
    }
    cleanupTimer = timerManager.setInterval(() => {
      try {
        for (const account of Object.values(userAccounts)) {
          if (account.pendingRideWrites) flushAccountRideWrites(account);
        }
        flushEntryReceipts();
        cleanupData();
      } catch (error) {
        handleError(error, 'periodicCleanup');
      }
    }, 5 * 60 * 1000); // 5分钟
    log('已启动定期清理任务，每5分钟执行一次', LOG_TYPES.CLEANUP);
  }

  // 计算下次执行时间
  function getNextExecutionTime() {
    const now = getBeijingTime();
    const next = new Date(now);
    next.setHours(scheduleTime.hour, scheduleTime.minute, 0, 0);
    if (next <= now) {
      // 如果今天的时间已过，设置为明天
      next.setDate(next.getDate() + 1);
    }
    return next;
  }

  // 执行下线任务
  async function executeOfflineTask() {
    log('开始执行每天凌晨4点的自动下线任务', LOG_TYPES.CLEANUP);
    RideManager.stopPendingQueues(() => true, '凌晨自动下线');
    RideManager.pendingOnlineRequests.clear();
    // 已下发的车仍可正常结算，但清场后再取消不能恢复凌晨四点前的排队项。
    for (const ride of RideManager.activeRides.values()) ride.removedUsersCache = [];

    // 清除60天前的日志和发车记录文件
    cleanupOldFiles();
    cleanupOldRecords(rideProgressDir, 42);
    cleanupOldRecords(entryReceiptDir, 42, '.jsonl');

    // 遍历所有房间和用户，执行下线操作
    for (const [roomName, room] of roomUsers.entries()) {
      // 清理房间中的用户项
      for (let i = room.users.length - 1; i >= 0; i--) {
        const userItem = room.users[i];
        // 直接移除所有用户项，因为新结构中只存储在线用户
        room.users.splice(i, 1);
        log(`自动下线用户: ${userItem.username} (UID: ${userItem.uid}) 从房间 ${roomName}`, LOG_TYPES.CLEANUP, { username: userItem.username, uid: userItem.uid, room: roomName });
      }
      // 如果房间为空，从roomUsers中移除
      if (room.users.length === 0) {
        roomUsers.delete(roomName);
        log(`自动下线: 房间 ${roomName} 已清空`, LOG_TYPES.CLEANUP, { room: roomName });
      }
    }

    // 发车历史由容量上限管理；待判责报告和冻结计数持续到实际重启。
    sendRoomsStatusToAll();
    log('自动下线任务执行完成', LOG_TYPES.CLEANUP);

    // 安排下一次执行
    scheduleNextExecution();
  }

  // 安排下一次执行
  function scheduleNextExecution() {
    const nextTime = getNextExecutionTime();
    const now = getBeijingTime();
    const delay = nextTime - now;
    log(`安排下次自动下线任务在: ${nextTime.toLocaleString()}`, LOG_TYPES.CLEANUP, { nextTime: nextTime.toLocaleString() });
    timerManager.setTimeout(executeOfflineTask, delay);
  }

  // 启动定时任务
  scheduleNextExecution();

  // 启动定期清理任务
  startPeriodicCleanup();
}


let restartPending = false;
const restartRequesters = new Set();

function handleRestartServer(socket) {
  if (!requireAdmin(socket)) return;
  requestServerRestart(socket);
  socket.emit('message', { type: 'restart-server-accepted' });
}

function requestServerRestart(socket) {
  if (socket) {
    for (const requester of restartRequesters) {
      if (requester.connected === false) restartRequesters.delete(requester);
    }
    restartRequesters.add(socket);
  }
  if (restartPending) return;
  restartPending = true;
  // 留出时间传送管理端回执，再让脚本向当前进程发送 SIGTERM。
  timerManager.setTimeout(executeServerRestart, 1000);
}

function finishServerRestart(error) {
  restartPending = false;
  if (error) {
    handleError(error, 'executeServerRestart');
    for (const socket of restartRequesters) {
      if (getConnectionBySocketId(socket.id)?.isAdmin) {
        emitSocketError(socket, '服务端重启失败，请查看服务端日志', 'restart-server');
      }
    }
  }
  restartRequesters.clear();
  scheduleQueuedRideChecks();
}

async function executeServerRestart() {
  if (RideManager.activeRides.size || RideManager.launchRecoveries.size) {
    log(`等待 ${RideManager.activeRides.size} 辆发车和 ${RideManager.launchRecoveries.size} 个取消车席位处理完毕再重启`, LOG_TYPES.INFO);
    timerManager.setTimeout(executeServerRestart, 30000);
    return;
  }

  try {
    log('开始执行重启任务', LOG_TYPES.INFO);
    await saveAllData();
    if (placeholderRides.size && !savePlaceholderRides()) throw new Error('占位交接记录保存失败，已取消重启');
    const { execFile } = require('child_process');
    const restartScript = path.join(__dirname, 'restart-server.sh');
    execFile('bash', [restartScript], (error, stdout, stderr) => {
      finishServerRestart(error);
      if (error) return;
      if (stderr) console.error(`重启脚本 stderr: ${stderr}`);
      console.log(`重启脚本 stdout: ${stdout}`);
    });
  } catch (error) {
    finishServerRestart(error);
  }
}

// 设置定时重启任务
function setupScheduledRestart() {
  // 定义重启时间：3:50
  const restartTimes = [
    { hour: 3, minute: 50 }
  ];

  // 计算下次执行时间
  function getNextRestartTime() {
    const now = getBeijingTime();
    let nextTime = null;
    let minTimeDiff = Infinity;

    // 检查今天的所有重启时间
    for (const time of restartTimes) {
      const candidate = new Date(now);
      candidate.setHours(time.hour, time.minute, 0, 0);

      if (candidate > now) {
        const timeDiff = candidate - now;
        if (timeDiff < minTimeDiff) {
          minTimeDiff = timeDiff;
          nextTime = candidate;
        }
      }
    }

    // 如果今天的时间已过，使用明天的第一个时间
    if (!nextTime) {
      nextTime = new Date(now);
      nextTime.setDate(nextTime.getDate() + 1);
      nextTime.setHours(restartTimes[0].hour, restartTimes[0].minute, 0, 0);
    }

    return nextTime;
  }

  // 定时与手动请求共用重启执行入口。

  // 安排下一次执行
  function scheduleNextRestart() {
    const nextTime = getNextRestartTime();
    const now = getBeijingTime();
    const delay = nextTime - now;
    log(`安排下次重启任务在: ${nextTime.toLocaleString()}`, LOG_TYPES.INFO, { nextTime: nextTime.toLocaleString() });
    timerManager.setTimeout(() => {
      requestServerRestart();
      scheduleNextRestart();
    }, delay);
  }

  // 启动定时任务
  scheduleNextRestart();
}


// Add root path handler
app.get('/', (req, res) => {
  res.send('WebSocket server is running on port 8080');
});

// 版本管理API
app.get('/api/version', (req, res) => {
  // 返回最新版本号
  res.json({
    version: versions.clientVersion,
    groupPurchasingVersion: versions.groupPurchasingVersion
  });
});

/**
 * 处理版本检查请求
 * @param {Object} socket - Socket.io连接对象
 * @returns {void}
 */
function handleCheckVersion(socket) {
  try {
    log(`处理版本检查请求, socketId: ${socket.id}`, LOG_TYPES.DEBUG);
    // 返回最新版本号
    socket.emit('message', {
      type: 'version-check-result',
      data: {
        version: versions.clientVersion,
        groupPurchasingVersion: versions.groupPurchasingVersion,
        serverVersion: SERVER_VERSION
      }
    });
    log(`发送版本信息给客户端, 客户端版本: ${versions.clientVersion}, 团购版本: ${versions.groupPurchasingVersion}`, LOG_TYPES.DEBUG);
  } catch (error) {
    handleError(error, 'handleCheckVersion');
  }
}

/**
 * 获取服务器URL
 * @returns {string} 服务器URL
 */
function getServerUrl() {
  // 这里可以根据实际部署情况返回正确的服务器URL
  return 'http://121.41.2.163:41013';
}

/**
 * 处理获取版本信息请求
 * @param {Object} socket - Socket.io连接对象
 */
function handleGetVersions(socket) {
  try {
    log(`处理获取版本信息请求, socketId: ${socket.id}`, LOG_TYPES.DEBUG);
    socket.emit('message', {
      type: 'versions-result',
      data: {
        clientVersion: versions.clientVersion,
        groupPurchasingVersion: versions.groupPurchasingVersion,
        serverVersion: SERVER_VERSION
      }
    });
  } catch (error) {
    handleError(error, 'handleGetVersions');
  }
}

/**
 * 处理更新版本信息请求
 * @param {Object} data - 更新版本数据
 * @param {string} data.clientVersion - 用户端版本
 * @param {string} data.groupPurchasingVersion - 团购版本
 * @param {Object} socket - Socket.io连接对象
 */
async function handleUpdateVersions(data, socket) {
  try {
    if (!requireAdmin(socket)) return;
    const { clientVersion, groupPurchasingVersion } = data;
    log(`处理更新版本信息请求, socketId: ${socket.id}`, LOG_TYPES.DEBUG);

    if ((clientVersion !== undefined && !isValidVersion(clientVersion)) ||
        (groupPurchasingVersion !== undefined && !isValidVersion(groupPurchasingVersion))) {
      emitSocketError(socket, '版本号格式无效');
      return;
    }

    if (clientVersion) {
      versions.clientVersion = clientVersion;
    }
    if (groupPurchasingVersion) {
      versions.groupPurchasingVersion = groupPurchasingVersion;
    }

    await saveData(VERSIONS_FILE, versions);

    socket.emit('message', {
      type: 'update-versions-result',
      data: {
        success: true,
        clientVersion: versions.clientVersion,
        groupPurchasingVersion: versions.groupPurchasingVersion
      }
    });

    log(`版本信息已更新: 用户端=${versions.clientVersion}, 团购=${versions.groupPurchasingVersion}`, LOG_TYPES.INFO);
  } catch (error) {
    handleError(error, 'handleUpdateVersions');
    socket.emit('message', {
      type: 'error',
      message: '更新版本信息失败'
    });
  }
}

/**
 * 处理上传用户端安装包
 * @param {Object} data - 上传数据
 * @param {string} data.fileName - 文件名
 * @param {string} data.fileData - 文件数据（Base64）
 * @param {boolean} data.isFirstChunk - 是否是第一个分片
 * @param {boolean} data.isLastChunk - 是否是最后一个分片
 * @param {number} data.offset - 当前偏移量
 * @param {number} data.totalSize - 总大小
 * @param {Object} socket - Socket.io连接对象
 */
async function handleUploadClientPackage(data, socket) {
  const requestType = 'upload-client-package';
  try {
    if (!requireAdmin(socket)) return;
    const { fileName, fileData, isFirstChunk, isLastChunk, offset, totalSize } = data;
    
    // 验证文件名
    if (fileName !== 'mojang.zip') {
      log(`文件名验证失败: ${fileName}, 期望: mojang.zip`, LOG_TYPES.ERROR);
      emitSocketError(socket, '文件名必须为 mojang.zip', requestType);
      return;
    }
    
    log(`处理上传用户端安装包: ${fileName}, isFirstChunk: ${isFirstChunk}, isLastChunk: ${isLastChunk}, socketId: ${socket.id}`, LOG_TYPES.DEBUG);

    const storage = uploadStorage.clientPackage;

    if (!validateUploadChunk(data, storage, 'mojang.zip', socket)) {
      if (!storage.ownerSocketId) downloadLocks.client = false;
      emitSocketError(socket, '上传分片无效、已过期或未按顺序上传', requestType);
      return;
    }
    if (isFirstChunk) {
      // 终止正在进行的用户端下载
      const terminatedCount = terminateDownloads('client');
      if (terminatedCount > 0) {
        log(`已终止 ${terminatedCount} 个用户端下载`, LOG_TYPES.INFO);
      }
      
      downloadLocks.client = true;
      log(`用户端下载已被锁定`, LOG_TYPES.INFO);
    }

    const currentChunk = storage.chunks[storage.chunks.length - 1].data;
    await scheduleUploadIngress(storage, 'clientPackage', socket.id, Buffer.byteLength(fileData, 'utf8'), isLastChunk);

    if (isLastChunk) {
      const fullBuffer = assembleUploadBuffer(storage);
      if (!fullBuffer) {
        resetUploadStorage('clientPackage');
        emitSocketError(socket, '上传分片不完整', requestType);
        return;
      }
      const filePath = path.join(__dirname, 'client', 'mojang.zip');
      const tempPath = `${filePath}.${process.pid}.tmp`;
      fs.writeFileSync(tempPath, fullBuffer);
      fs.renameSync(tempPath, filePath);
      resetUploadStorage('clientPackage');

      socket.emit('message', {
        type: 'upload-client-package-result',
        data: {
          success: true,
          message: '用户端安装包上传成功'
        }
      });

      log(`用户端安装包已更新，下载已解锁，大小: ${fullBuffer.length} bytes`, LOG_TYPES.FILE, { socketId: socket.id });
    } else {
      socket.emit('message', {
        type: 'upload-progress',
        data: {
          progress: Math.round(((offset + currentChunk.length) / totalSize) * 100)
        }
      });
    }
  } catch (error) {
    resetUploadStorage('clientPackage');
    handleError(error, 'handleUploadClientPackage');
    emitSocketError(socket, '上传用户端安装包失败', requestType);
  }
}

/**
 * 处理上传团购安装包
 * @param {Object} data - 上传数据
 * @param {string} data.fileName - 文件名
 * @param {string} data.fileData - 文件数据（Base64）
 * @param {boolean} data.isFirstChunk - 是否是第一个分片
 * @param {boolean} data.isLastChunk - 是否是最后一个分片
 * @param {number} data.offset - 当前偏移量
 * @param {number} data.totalSize - 总大小
 * @param {Object} socket - Socket.io连接对象
 */
async function handleUploadGroupPurchasingPackage(data, socket) {
  const requestType = 'upload-group-purchasing-package';
  try {
    if (!requireAdmin(socket)) return;
    const { fileName, fileData, isFirstChunk, isLastChunk, offset, totalSize } = data;
    
    // 验证文件名
    if (fileName !== 'ArtifactsGroupPurchasing.zip') {
      log(`文件名验证失败: ${fileName}, 期望: ArtifactsGroupPurchasing.zip`, LOG_TYPES.ERROR);
      emitSocketError(socket, '文件名必须为 ArtifactsGroupPurchasing.zip', requestType);
      return;
    }
    
    log(`处理上传团购安装包: ${fileName}, isFirstChunk: ${isFirstChunk}, isLastChunk: ${isLastChunk}, socketId: ${socket.id}`, LOG_TYPES.DEBUG);

    const storage = uploadStorage.groupPurchasingPackage;

    if (!validateUploadChunk(data, storage, 'ArtifactsGroupPurchasing.zip', socket)) {
      if (!storage.ownerSocketId) downloadLocks.groupPurchasing = false;
      emitSocketError(socket, '上传分片无效、已过期或未按顺序上传', requestType);
      return;
    }
    if (isFirstChunk) {
      // 终止正在进行的团购下载
      const terminatedCount = terminateDownloads('groupPurchasing');
      if (terminatedCount > 0) {
        log(`已终止 ${terminatedCount} 个团购下载`, LOG_TYPES.INFO);
      }
      
      downloadLocks.groupPurchasing = true;
      log(`团购下载已被锁定`, LOG_TYPES.INFO);
    }

    const currentChunk = storage.chunks[storage.chunks.length - 1].data;
    await scheduleUploadIngress(storage, 'groupPurchasingPackage', socket.id, Buffer.byteLength(fileData, 'utf8'), isLastChunk);

    if (isLastChunk) {
      const fullBuffer = assembleUploadBuffer(storage);
      if (!fullBuffer) {
        resetUploadStorage('groupPurchasingPackage');
        emitSocketError(socket, '上传分片不完整', requestType);
        return;
      }
      const filePath = path.join(__dirname, 'JsScript', 'ArtifactsGroupPurchasing.zip');
      const tempPath = `${filePath}.${process.pid}.tmp`;
      fs.writeFileSync(tempPath, fullBuffer);
      fs.renameSync(tempPath, filePath);
      resetUploadStorage('groupPurchasingPackage');

      socket.emit('message', {
        type: 'upload-group-purchasing-package-result',
        data: {
          success: true,
          message: '团购安装包上传成功'
        }
      });

      log(`团购安装包已更新，下载已解锁，大小: ${fullBuffer.length} bytes`, LOG_TYPES.FILE, { socketId: socket.id });
    } else {
      socket.emit('message', {
        type: 'upload-progress',
        data: {
          progress: Math.round(((offset + currentChunk.length) / totalSize) * 100)
        }
      });
    }
  } catch (error) {
    resetUploadStorage('groupPurchasingPackage');
    handleError(error, 'handleUploadGroupPurchasingPackage');
    emitSocketError(socket, '上传团购安装包失败', requestType);
  }
}

// 应用带宽限制中间件
app.use(bandwidthLimitMiddleware);

// 新旧下载路径共用锁及跟踪。响应正常结束也会触发 close，每个请求只记录一次最终结果。
function servePackage(type, folder, fileName) {
  const label = type === 'client' ? '用户端' : '团购';
  return (req, res) => {
    if (downloadLocks[type]) {
      log(`${label}下载被锁定，拒绝请求`, LOG_TYPES.WARN);
      return res.status(503).json({ error: 'download-locked', message: '正在上传中，请稍后再试' });
    }
    const id = crypto.randomBytes(12).toString('hex');
    activeDownloads.set(id, { id, type, startTime: Date.now(), response: res });
    log(`${label}下载开始: ${id} ${req.method} ${req.path}`, LOG_TYPES.FILE);
    function finish() {
      if (!activeDownloads.delete(id)) return;
      const code = res.statusCode;
      const ok = code >= 200 && code < 400;
      const result = !res.writableFinished ? '中断' : !ok ? '失败' :
        req.method === 'HEAD' || code === 304 ? '检查完成' : code === 206 ? '分段完成' : '完成';
      log(`${label}下载${result}: ${id} HTTP ${code}`, ok && res.writableFinished ? LOG_TYPES.FILE : LOG_TYPES.WARN);
    }
    res.once('finish', finish);
    res.once('close', finish);
    res.sendFile(path.join(__dirname, folder, fileName), error => {
      if (!error || res.destroyed || !activeDownloads.has(id)) return;
      if (res.headersSent) return res.destroy();
      res.status(error.statusCode || error.status || 500).end();
    });
  };
}

app.get(['/server/client/mojang.zip', '/client/mojang.zip'], servePackage('client', 'client', 'mojang.zip'));
app.get('/JsScript/ArtifactsGroupPurchasing.zip',
  servePackage('groupPurchasing', 'JsScript', 'ArtifactsGroupPurchasing.zip'));

// 额外的静态文件服务，确保 /client 路径也能访问
app.use('/client', express.static(path.join(__dirname, 'client')));

// 静态文件服务，提供JsScript目录
app.use('/JsScript', express.static(path.join(__dirname, 'JsScript')));

// ==================== 11. 日志和记录管理 ====================
/**
 * 处理获取日志文件列表
 * @param {Object} socket - Socket.io连接对象
 * @returns {void}
 * @example
 * // 处理获取日志文件列表
 * handleGetLogFiles(socket);
 */
function handleGetLogFiles(socket) {
  // 检查是否已登录且是管理员
  const socketData = getConnectionBySocketId(socket.id);
  if (!socketData || !socketData.isAdmin) {
    socket.emit('message', {
      type: 'error',
      message: '权限不足'
    });
    return;
  }

  const fs = require('fs');
  const logDir = path.join(__dirname, 'log');

  try {
    // 检查log目录是否存在
    if (!fs.existsSync(logDir)) {
      // 如果目录不存在，创建它
      fs.mkdirSync(logDir, { recursive: true });
      // 发送空列表
      socket.emit('message', {
        type: 'log-files',
        data: []
      });
      log('创建log目录并发送空日志文件列表给管理员');
      return;
    }

    const files = fs.readdirSync(logDir).filter(file => file.endsWith('.log'));
    socket.emit('message', {
      type: 'log-files',
      data: files
    });
    log('发送日志文件列表给管理员', LOG_TYPES.DEBUG);
  } catch (error) {
    socket.emit('message', {
      type: 'error',
      message: '获取日志文件列表失败'
    });
    log(`获取日志文件列表失败: ${error.message}`, LOG_TYPES.ERROR);
  }
}

// 只保留每个管理连接当前的查询和命中位置。日志追加时沿用第一次查询的文件长度。
const activeLogQueries = new WeakMap();
const activeGainQueries = new WeakMap();
const logSearchIndexes = new WeakMap();
const logSnapshots = new WeakMap();
const LOG_BLOCK_BYTES = 32 * 1024;
const LOG_LINE_LIMIT = 1024 * 1024;

// 正向、反向读取都以完整行作为边界。先拼接字节再解码，避免截断中文和跨块的 CRLF。
async function scanLogLines(file, start, end, reverse, isCurrent, visit) {
  let offset = reverse ? end : start;
  let carry = Buffer.alloc(0);
  function emit(buffer, position) {
    if (buffer.length > LOG_LINE_LIMIT) throw new Error('LOG_LINE_TOO_LONG');
    return visit(buffer.toString('utf8').replace(/\r?\n$/, ''), position, buffer.length);
  }
  while (reverse ? offset > start : offset < end) {
    if (!isCurrent()) return;
    const length = Math.min(reverse ? offset - start : end - offset, LOG_BLOCK_BYTES);
    const position = reverse ? offset - length : offset;
    const block = Buffer.allocUnsafe(length);
    const { bytesRead } = await file.read(block, 0, length, position);
    if (bytesRead !== length) throw new Error('LOG_CHANGED');
    if (reverse) {
      const data = carry.length ? Buffer.concat([block, carry]) : block;
      let tail = data.length;
      while (tail > 1) {
        const lf = data.lastIndexOf(10, tail - 2);
        if (lf < 0) break;
        if (!emit(data.subarray(lf + 1, tail), position + lf + 1)) return;
        tail = lf + 1;
      }
      carry = data.subarray(0, tail);
      offset = position;
    } else {
      const data = carry.length ? Buffer.concat([carry, block]) : block;
      const base = position - carry.length;
      let head = 0;
      for (let lf = data.indexOf(10); lf >= 0; lf = data.indexOf(10, head)) {
        if (!emit(data.subarray(head, lf + 1), base + head)) return;
        head = lf + 1;
      }
      carry = data.subarray(head);
      offset += length;
    }
    if (carry.length > LOG_LINE_LIMIT) throw new Error('LOG_LINE_TOO_LONG');
  }
  if (carry.length && isCurrent()) emit(carry, reverse ? start : end - carry.length);
}

function matchesLogEvent(line, event) {
  return event === 'all' || /^\[\d{1,2}:\d{2}:\d{2}\] \[([A-Z]+)\]/.exec(line)?.[1] === event;
}

// 与文本查看器相同，按从前到后、不重叠的字面匹配计数，同一行可有多处命中。
async function getLogSearchIndex(file, filePath, query, size, isCurrent, socket) {
  const { event, keyword } = query;
  const cached = socket && logSearchIndexes.get(socket);
  if (query.snapshot != null && cached?.filePath === filePath && cached.size === size &&
      cached.event === event && cached.keyword === keyword) return cached;

  const index = { filePath, event, keyword, size, offsets: [], counts: [], total: 0 };
  await scanLogLines(file, 0, size, false, isCurrent, (line, offset) => {
    if (!matchesLogEvent(line, event)) return true;
    const prior = index.total;
    for (let at = line.indexOf(keyword); at >= 0; at = line.indexOf(keyword, at + keyword.length)) index.total++;
    if (index.total !== prior) {
      index.offsets.push(offset);
      index.counts.push(index.total);
    }
    return true;
  });
  if (socket && isCurrent()) logSearchIndexes.set(socket, index);
  return index;
}

function lowerLogBound(values, target) {
  let low = 0, high = values.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (values[mid] < target) low = mid + 1;
    else high = mid;
  }
  return low;
}

function logFileChanged(previous, current) {
  return previous.dev !== current.dev || previous.ino !== current.ino ||
    previous.birthtimeMs !== current.birthtimeMs || current.size < previous.size ||
    (current.size === previous.size && (previous.mtimeMs !== current.mtimeMs || previous.ctimeMs !== current.ctimeMs));
}

async function readLogPage(filePath, query, isCurrent, socket) {
  const { before, after, event, keyword, match } = query;
  const file = await fs.promises.open(filePath, 'r');
  try {
    const stat = await file.stat();
    if (!isCurrent()) return null;
    const { size } = stat;
    const snapshot = query.snapshot ?? size;
    const end = before ?? snapshot;
    // 允许同一日志继续追加。替换、截断或等长改写后，原字节位置和命中数都已失效。
    const previous = socket && logSnapshots.get(socket);
    if (query.snapshot != null && previous?.filePath === filePath && previous.snapshot === snapshot &&
        logFileChanged(previous.stat, stat)) {
      logSearchIndexes.delete(socket);
      return { error: '日志文件已变更，请刷新' };
    }
    if (snapshot > size || end > snapshot || after > snapshot) return { error: '日志文件已变更，请刷新' };
    if (socket) {
      if (!keyword || query.snapshot == null || previous?.filePath !== filePath || previous.snapshot !== snapshot) {
        logSearchIndexes.delete(socket);
      }
      logSnapshots.set(socket, { filePath, snapshot, stat });
    }
    const index = keyword && query.searchMode
      ? await getLogSearchIndex(file, filePath, query, snapshot, isCurrent, socket) : null;
    if (!isCurrent()) return null;
    const total = index?.total || 0;
    const rows = [];
    let first = snapshot, nextBefore = null, nextAfter = null;
    const limit = query.bulk ? 2000 : 200;
    const byteLimit = query.bulk ? 192 * 1024 : 64 * 1024;
    async function collect(start, stop, reverse, count, bytes) {
      let taken = 0, used = 0;
      await scanLogLines(file, start, stop, reverse, isCurrent, (line, offset, length) => {
        if (!matchesLogEvent(line, event)) return true;
        if (keyword && query.searchMode !== 'context' && !line.includes(keyword)) return true;
        if (taken >= count || (taken && used + length > bytes)) {
          if (reverse) nextBefore = offset + length;
          else nextAfter = offset;
          return false;
        }
        rows.push(line);
        used += length;
        taken++;
        first = Math.min(offset, first);
        return true;
      });
      if (reverse) rows.reverse();
    }
    if (match != null && total) {
      if (match > total) return { error: '匹配位置已变更，请刷新' };
      const center = index.offsets[lowerLogBound(index.counts, match)];
      await collect(0, center, true, 100, byteLimit / 2);
      await collect(center, snapshot, false, 100, byteLimit / 2);
    } else if (after != null) {
      await collect(after, snapshot, false, limit, byteLimit);
    } else if (!index || total || query.searchMode === 'context') {
      await collect(0, end, true, limit, byteLimit);
    }
    if (!isCurrent()) return null;
    const hitBase = index ? index.counts[lowerLogBound(index.offsets, first) - 1] || 0 : 0;
    return { content: rows.join('\n'), before: end, snapshot, nextBefore, nextAfter, lines: rows.length, total, hitBase };
  } catch (error) {
    if (error.message === 'LOG_LINE_TOO_LONG') return { error: '日志单行过长，请下载完整文件查看' };
    if (error.message === 'LOG_CHANGED') return { error: '日志文件已变更，请刷新' };
    throw error;
  } finally {
    await file.close();
  }
}

// 浏览器支持原生 gzip 解压时才压缩正文，小响应和旧管理端继续使用文本。
async function encodeLogContent(content, compress) {
  if (compress && Buffer.byteLength(content) >= 1024) {
    const zipped = await gzipLog(content);
    if (zipped.length < Buffer.byteLength(content)) return { content: zipped, encoding: 'gzip' };
  }
  return { content };
}

/**
 * 处理获取日志文件内容
 * @param {Object} data - 获取日志文件内容数据
 * @param {string} data.fileName - 日志文件名
 * @param {Object} socket - Socket.io连接对象
 * @returns {Promise<void>}
 * @example
 * // 处理获取日志文件内容
 * await handleGetLogFileContent({ fileName: '2024-01-01.log' }, socket);
 */
async function handleGetLogFileContent(data, socket) {
  // 检查是否已登录且是管理员
  const socketData = getConnectionBySocketId(socket.id);
  if (!socketData || !socketData.isAdmin) {
    socket.emit('message', {
      type: 'error',
      message: '权限不足'
    });
    return;
  }

  const { fileName } = data;

  if (!fileName) {
    socket.emit('message', {
      type: 'error',
      message: '文件名不能为空'
    });
    return;
  }

  const fs = require('fs');
  const logDir = path.join(__dirname, 'log');
  if (!/^\d{4}-\d{2}-\d{2}\.log$/.test(fileName)) {
    emitSocketError(socket, '日志文件名无效');
    return;
  }
  const filePath = resolvePathWithin(logDir, fileName);
  if (!filePath) {
    emitSocketError(socket, '日志文件路径无效');
    return;
  }

  if (data.page != null) {
    const { id, before, after, snapshot, event, keyword, match, searchMode, bulk, gzip } = data.page;
    const invalidOffset = value => value != null && (!Number.isSafeInteger(value) || value < 0);
    if (!Number.isSafeInteger(id) || [before, after, snapshot].some(invalidOffset) ||
        [before, after, match].filter(value => value != null).length > 1 ||
        typeof event !== 'string' || !/^(?:all|[A-Z]{1,16})$/.test(event) ||
        typeof keyword !== 'string' || keyword.length > 256 || /[\r\n]/.test(keyword) ||
        (searchMode != null && !['context', 'matches'].includes(searchMode)) ||
        (match != null && (!keyword || !searchMode || !Number.isSafeInteger(match) || match < 1))) {
      return emitSocketError(socket, '日志分页参数无效');
    }
    const query = { id, before, after, snapshot, event, keyword, match, searchMode, bulk: bulk === true };
    activeLogQueries.set(socket, query);
    const current = () => activeLogQueries.get(socket) === query && socket.connected !== false &&
      getConnectionBySocketId(socket.id)?.isAdmin;
    try {
      const result = await readLogPage(filePath, query, current, socket);
      if (result && current()) {
        const { content = '', ...page } = result;
        const body = await encodeLogContent(content, gzip === true);
        if (current()) socket.emit('message', { type: 'log-file-content', fileName, ...body, page: { id, ...page } });
      }
    } catch (error) {
      const missing = error.code === 'ENOENT';
      if (!missing) handleError(error, '读取分段日志');
      if (current()) socket.emit('message', { type: 'log-file-content', fileName, content: '',
        page: { id, error: missing ? '该日期无日志文件' : '读取日志文件失败' } });
    } finally {
      if (activeLogQueries.get(socket) === query) activeLogQueries.delete(socket);
    }
    return;
  }

  // 兼容尚未升级的管理页面。新版浏览始终传入分页参数，主动下载走独立接口。
  try {
    const content = await fs.promises.readFile(filePath, 'utf8');
    socket.emit('message', {
      type: 'log-file-content',
      fileName: fileName,
      content: content
    });
    log(`发送日志文件 ${fileName} 内容给管理员`, LOG_TYPES.ADMIN);
  } catch (error) {
    socket.emit('message', {
      type: 'error',
      message: '读取日志文件失败'
    });
    log(`读取日志文件 ${fileName} 失败: ${error.message}`, LOG_TYPES.ERROR);
  }
}

// 处理下载日志文件
async function handleDownloadLogFile(data, socket) {
  // 检查是否已登录且是管理员
  const socketData = getConnectionBySocketId(socket.id);
  if (!socketData || !socketData.isAdmin) {
    socket.emit('message', {
      type: 'error',
      message: '权限不足'
    });
    return;
  }

  const { fileName } = data;

  if (!fileName) {
    socket.emit('message', {
      type: 'error',
      message: '文件名不能为空'
    });
    return;
  }

  const fs = require('fs');
  const logDir = path.join(__dirname, 'log');
  if (!/^\d{4}-\d{2}-\d{2}\.log$/.test(fileName)) {
    emitSocketError(socket, '日志文件名无效');
    return;
  }
  const filePath = resolvePathWithin(logDir, fileName);
  if (!filePath) {
    emitSocketError(socket, '日志文件路径无效');
    return;
  }

  try {
    // 检查文件是否存在
    if (!fs.existsSync(filePath)) {
      socket.emit('message', {
        type: 'error',
        message: '日志文件不存在'
      });
      return;
    }

    // 读取文件内容
    const content = await fs.promises.readFile(filePath, 'utf8');

    const body = await encodeLogContent(content, data.gzip === true);
    if (!getConnectionBySocketId(socket.id)?.isAdmin) return;
    socket.emit('message', { type: 'log-file-download', fileName, ...body });
    log(`发送日志文件 ${fileName} 下载给管理员`, LOG_TYPES.ADMIN);
  } catch (error) {
    socket.emit('message', {
      type: 'error',
      message: '下载日志文件失败'
    });
    log(`下载日志文件 ${fileName} 失败: ${error.message}`, LOG_TYPES.ERROR);
  }
}

// 处理获取发车记录
async function handleGetRideRecords(data, socket) {
  // 检查是否已登录且是管理员
  const socketData = getConnectionBySocketId(socket.id);
  if (!socketData || !socketData.isAdmin) {
    socket.emit('message', {
      type: 'error',
      message: '权限不足'
    });
    return;
  }

  const { date } = data;

  if (!isValidDateString(date)) {
    socket.emit('message', {
      type: 'error',
      message: '日期不能为空'
    });
    return;
  }

  try {
    const filePath = resolvePathWithin(rideRecordsDir, `${date}.json`);

    const records = new Map();
    if (fs.existsSync(filePath)) {
      const list = JSON.parse(await fs.promises.readFile(filePath, 'utf8'));
      for (const record of list) records.set(record.rideId, record);
    }
    // 账户结算可能先于日文件写成功。查询时覆盖旧状态，避免把已判责的车显示为仍在收证。
    for (const account of Object.values(userAccounts)) {
      for (const { ride } of Object.values(account.pendingRideWrites || {})) {
        if (getRideDateString(ride.createdAt) === date) records.set(ride.rideId, ride);
      }
    }
    for (const ride of rideRecords) {
      if (getRideDateString(ride.createdAt) === date) records.set(ride.rideId, ride);
    }
    socket.emit('message', {
      type: 'ride-records', date, supportsRideProgress: true,
      data: Array.from(records.values(), ({ pointEntries, jar, ...record }) => {
        if (!jar) return record;
        // 正常车按席位记账，入场炸车按账号扣补，不能把同账号的扣分归到第一席。
        const jarPoints = (pointEntries || []).map(({accountId,uid,kind,before,after}) =>
          uid ? {uid,kind,before,after} : {accountId,kind,before,after});
        return { ...record, ...Jar.detail(jar), jarPoints };
      })
    });
    log(`发送 ${date} 的发车记录给管理员，共 ${records.size} 条`, LOG_TYPES.DEBUG);
  } catch (error) {
    handleError(error, 'handleGetRideRecords');
    socket.emit('message', {
      type: 'error',
      message: '读取发车记录失败'
    });
  }
}

/**
 * 处理获取收益记录
 * @param {Object} data - 请求数据
 * @param {string} data.type - 类型：day(日榜), week(周榜), version(版本榜)
 * @param {string} [data.date] - 日期（YYYY-MM-DD格式，日榜时必填）
 * @param {string} [data.requestAccountId] - 请求者的账户ID（用于标记"自己"）
 * @param {Object} socket - Socket.io连接对象
 */
async function handleGetGainRecords(data, socket) {
  // 版榜逐日读文件可能比日榜更晚返回。每个连接只发送最后一次选择的结果。
  const query = Symbol();
  activeGainQueries.set(socket, query);
  try {
    const { gainType, date, requestAccountId } = data;
    const type = gainType;

    // 获取指定日期的收益文件路径列表
    function getDateFiles(targetDate) {
      if (!isValidDateString(targetDate)) return [];
      const filePath = path.join(gainRecordsDir, `${targetDate}.json`);
      if (fs.existsSync(filePath)) {
        return [filePath];
      }
      // 如果文件不存在，创建包含兜底记录的文件
      getOrCreateGainRecords(targetDate);
      return [filePath];
    }

    // 日榜与周期榜使用同一业务日期，整天递减不会受运行主机的时区或夏令时影响。
    function getRecentGainFiles(days) {
      const files = [];
      const day = new Date(getTodayDateStr() + 'T00:00:00Z');
      for (let i = 0; i < days; i++) {
        const dateStr = day.toISOString().slice(0, 10);
        const filePath = path.join(gainRecordsDir, dateStr + '.json');
        if (fs.existsSync(filePath)) files.push(filePath);
        day.setUTCDate(day.getUTCDate() - 1);
      }
      return files;
    }

    // 根据类型确定要读取的文件列表
    let filesToRead = [];
    let displayType = '';

    if (type === 'day') {
      // 日榜：指定日期
      if (!date) {
        socket.emit('message', {
          type: 'error',
          message: '日期不能为空'
        });
        return;
      }
      if (!isValidDateString(date)) {
        emitSocketError(socket, '日期格式无效');
        return;
      }
      filesToRead = getDateFiles(date);
      displayType = date;
    } else if (type === 'week' || type === 'version') {
      filesToRead = getRecentGainFiles(type === 'week' ? 7 : 42);
      displayType = type === 'week' ? '最近7天' : '最近42天版榜';
    } else {
      socket.emit('message', {
        type: 'error',
        message: '无效的排行榜类型'
      });
      return;
    }

    // 步骤1：读取所有收益记录文件，构建用户-日期的二维数组
    // 数据结构：userDateMap[accountId|gameAccount][date] = { expGain, moraGain }
    const userDateMap = new Map();

    for (const filePath of filesToRead) {
      if (activeGainQueries.get(socket) !== query) return;
      try {
        const content = await fs.promises.readFile(filePath, 'utf8');
        if (activeGainQueries.get(socket) !== query) return;
        if (content) {
          const records = JSON.parse(content);
          const date = path.basename(filePath, '.json'); // 从文件名提取日期

          for (const [accountId, gainList] of Object.entries(records)) {
            for (const gain of gainList) {
              const userKey = `${accountId}|${gain.gameAccount}`;
              
              // 初始化用户数据结构
              if (!userDateMap.has(userKey)) {
                userDateMap.set(userKey, {
                  accountId: accountId,
                  gameAccount: gain.gameAccount,
                  dailyData: new Map() // date -> { expGain, moraGain }
                });
              }
              
              // 累加当日收益
              const userData = userDateMap.get(userKey);
              if (!userData.dailyData.has(date)) {
                userData.dailyData.set(date, { expGain: 0, moraGain: 0 });
              }
              const dailyRecord = userData.dailyData.get(date);
              dailyRecord.expGain += gain.expGain || 0;
              dailyRecord.moraGain += gain.moraGain || 0;
            }
          }
        }
      } catch (parseError) {
        log(`解析收益记录文件失败: ${parseError.message}`, LOG_TYPES.ERROR);
      }
    }

    // 步骤2：处理二维数组
    // 规则：小于0的项归零，经验+摩拉大于26万的双双归零
    for (const [userKey, userData] of userDateMap.entries()) {
      for (const [date, dailyRecord] of userData.dailyData.entries()) {
        // 查询排行榜会反复读取相同历史。只记录首次异常或数值变化，正常后可再次告警。
        const key = JSON.stringify([userKey, date]);
        const value = `${dailyRecord.expGain},${dailyRecord.moraGain}`;
        const changed = gainWarningValues.get(key) !== value;
        if (dailyRecord.expGain < 0 || dailyRecord.moraGain < 0 || dailyRecord.expGain + dailyRecord.moraGain > 260000) {
          gainWarningValues.set(key, value);
        } else {
          gainWarningValues.delete(key);
        }
        if (dailyRecord.expGain < 0) {
          if (changed) log(`用户 ${userKey} ${date} 经验收益(${dailyRecord.expGain})为负数，已归零`, LOG_TYPES.WARN);
          dailyRecord.expGain = 0;
        }
        if (dailyRecord.moraGain < 0) {
          if (changed) log(`用户 ${userKey} ${date} 摩拉收益(${dailyRecord.moraGain})为负数，已归零`, LOG_TYPES.WARN);
          dailyRecord.moraGain = 0;
        }
        
        // 经验+摩拉大于26万的双双归零
        if (dailyRecord.expGain + dailyRecord.moraGain > 260000) {
          if (changed) log(`用户 ${userKey} ${date} 单日收益(${dailyRecord.expGain}+${dailyRecord.moraGain}=${dailyRecord.expGain + dailyRecord.moraGain})超过26万，已归零`, LOG_TYPES.WARN);
          dailyRecord.expGain = 0;
          dailyRecord.moraGain = 0;
        }
      }
    }

    // 步骤3：根据请求类型收集对应数据并累加
    // 确定需要包含的日期范围
    let targetDates = new Set();
    for (const filePath of filesToRead) {
      targetDates.add(path.basename(filePath, '.json'));
    }

    // 累加目标日期范围内的收益
    const mergedMap = new Map();
    for (const [userKey, userData] of userDateMap.entries()) {
      let totalExp = 0;
      let totalMora = 0;
      
      for (const [date, dailyRecord] of userData.dailyData.entries()) {
        if (targetDates.has(date)) {
          totalExp += dailyRecord.expGain;
          totalMora += dailyRecord.moraGain;
        }
      }
      
      if (totalExp > 0 || totalMora > 0) {
        mergedMap.set(userKey, {
          accountId: userData.accountId,
          gameAccount: userData.gameAccount,
          expGain: totalExp,
          moraGain: totalMora
        });
      }
    }

    const mergedData = Array.from(mergedMap.values());

    // 按总收益降序排序
    mergedData.sort((a, b) => {
      const totalA = a.expGain + a.moraGain;
      const totalB = b.expGain + b.moraGain;
      return totalB - totalA;
    });

    let isAdmin = false;
    const socketData = getConnectionBySocketId(socket.id);
    if (socketData) {
      isAdmin = socketData.isAdmin || false;
    }

    const resultData = mergedData.map(item => {
      const username = item.accountId;
      const isSelf = requestAccountId && item.accountId === requestAccountId;
      const baseName = `${username}-${item.gameAccount}`;
      return {
        ...item,
        username: username,
        isSelf: isSelf,
        isAdmin: isAdmin,
        displayName: isAdmin ? baseName : (isSelf ? `${baseName}（自己）` : baseName)
      };
    });

    if (activeGainQueries.get(socket) !== query) return;
    socket.emit('message', {
      type: 'gain-records',
      data: resultData
    });
    log(`发送收益排行榜(${displayType})给客户端，共 ${resultData.length} 条（合并后）`, LOG_TYPES.DEBUG);
  } catch (error) {
    if (activeGainQueries.get(socket) !== query) return;
    handleError(error, 'handleGetGainRecords');
    socket.emit('message', {
      type: 'error',
      message: '读取收益记录失败'
    });
  }
}

// ==================== 12. WebSocket连接处理 ====================
io.on('connection', (socket) => {
  // 连接限制
  const totalConnections = getTotalConnections();
  log('收到新连接', LOG_TYPES.SOCKET, { socketId: socket.id });

  // 超过最大连接数，拒绝连接
  if (totalConnections >= MAX_CONNECTIONS) {
    log(`连接数已达上限，拒绝连接: ${socket.id}`);
    socket.emit('message', { type: 'error', message: '服务器繁忙，请稍后重试' });
    socket.disconnect();
    return;
  }

  // 初始连接信息，等待登录

  // 设置超时断开
  let authTimeout = timerManager.setTimeout(() => {
    if (!hasConnection(socket.id)) {
      log(`Socket ${socket.id} 认证超时，正在断开连接`);
      socket.disconnect();
    }
  }, 30000); // 30秒内未认证则断开

  // 保存超时ID，以便清除
  socket.authTimeout = authTimeout;

  // 统一处理消息
  socket.on('message', async (data) => {
    await handleReceivedMessage(socket, data);
  });

  // 申请和日志都需要逐次确认，避免断线后缓存的动作作用于下一次冻结。
  let unfreezeBusy = false;
  socket.on('self-unfreeze', async (data, reply) => {
    if (typeof reply !== 'function') return;
    if (unfreezeBusy) return reply({ error: '上一项操作尚未完成' });
    unfreezeBusy = true;
    try {
      const result = await handleSelfUnfreeze(socket, data);
      if (socket.connected) reply(result);
    } catch (error) {
      handleError(error, 'self-unfreeze');
      if (socket.connected) reply({ error: '处理失败，请刷新后重试' });
    } finally { unfreezeBusy = false; }
  });

  // Handle disconnection
  socket.on('disconnect', () => {
    endUnfreezeUpload(socket, 'interrupted');
    activeGainQueries.delete(socket);
    activeLogQueries.delete(socket);
    logSearchIndexes.delete(socket);
    logSnapshots.delete(socket);
    // 截图可能仍在桌面采集中，尚未产生任何分片。手机离线也要停止对应请求。
    for (const command of remoteCommandTimers.values()) {
      if (command.mobileSocketId === socket.id && command.command === 'get-screenshot') {
        io.sockets.sockets.get(command.desktopSocketId)?.emit('message', { type: 'mobile-control-command',
          command: 'cancel-screenshot', requestId: command.requestId, params: { targetSocketId: socket.id } });
      }
    }
    for (const [key, transfer] of remoteTransfers.entries()) {
      if (transfer.desktopSocketId === socket.id || transfer.mobileSocketId === socket.id) {
        cancelRemoteTransfer(key, '远程连接已断开', transfer.mobileSocketId !== socket.id);
      }
    }
    for (const [key, command] of remoteCommandTimers.entries()) {
      if (command.desktopSocketId === socket.id || command.mobileSocketId === socket.id) {
        clearTimeout(command.timer);
        remoteCommandTimers.delete(key);
        if (command.mobileSocketId !== socket.id) {
          const mobileSocket = io.sockets.sockets.get(command.mobileSocketId);
          if (mobileSocket?.connected) emitMobileCommandError(mobileSocket, command.legacySchedule ? '' : command.requestId, '远程连接已断开');
        }
      }
    }
    if (socket.authTimeout) timerManager.clearTimeout(socket.authTimeout);
    loginKeys.delete(socket.id);
    RideManager.clearProtection(socket.id);
    RideManager.stopPendingQueues(seat => seat.socketId === socket.id || seat.mobileId === socket.id, '原连接已断开');

    // 按连接 ID 清理，管理员和普通账号可能同名。
    if (hasConnection(socket.id)) {
      const disconnected = getConnectionBySocketId(socket.id);
      deleteConnection(socket.id);

      // 计算当前连接数
      const totalConnections = getTotalConnections();
      log(`断开连接，当前总数: ${totalConnections}`, LOG_TYPES.SOCKET, { accountId: disconnected.accountId, socketId: socket.id });

      for (const [key, storage] of Object.entries(uploadStorage)) {
        if (storage.ownerSocketId === socket.id) {
          resetUploadStorage(key);
        }
      }

      // 查找该socket对应的所有上线用户（从roomUsers）
      const usersToOffline = findUsersBySocketId(socket.id);

      // 同时检查RideManager.activeRides中是否有关联的用户（发车中的用户已从roomUsers移除）
      RideManager.activeRides.forEach((ride, rideId) => {
        if (ride.riders) {
          for (const offlineRider of ride.riders.filter(r => r.socketId === socket.id)) {
            ride.readyStatus.delete(offlineRider.uid);
            // 发车中断开连接的用户也需要处理
            usersToOffline.push({
              ...offlineRider,
              roomName: ride.roomName
            });
            log(`发现发车中断开连接的用户: ${offlineRider.username} (${offlineRider.uid}) 在发车 ${rideId}`, LOG_TYPES.RIDE);
          }
        }
      });

      // 逐个下线所有用户
      usersToOffline.forEach(user => {
        // 直接调用下线逻辑，不需要通过socket获取accountId
        // 因为连接已经断开，socket可能已经无效
        const offlineData = {
          type: 'user-offline',
          uid: user.uid,
          room: user.roomName,
          operatorAccountId: user.accountId, // 直接传递账户ID
          reason: '用户断开连接自动下线'
        };

        // 执行下线操作，传入null因为socket已断开
        handleUserOffline(offlineData, null);
      });

      // 发送更新后的房间状态给所有客户端
      sendRoomsStatusToAll();
    }
  });
});

// ==================== 13. 错误处理和进程管理 ====================
let shuttingDown = false;

// 未捕获异常后停止接收新请求，由外部进程管理器负责重启
process.on('uncaughtException', (error) => {
  handleError(error, 'uncaughtException');
  cleanupAndExit();
});

process.on('unhandledRejection', (reason, promise) => {
  const error = reason instanceof Error ? reason : new Error(String(reason));
  handleError(error, 'unhandledRejection');
  cleanupAndExit();
});

// 未捕获的异常监听器（Node.js 12+）
process.on('uncaughtExceptionMonitor', (error, origin) => {
  handleError(error, `uncaughtExceptionMonitor - origin: ${origin}`);
});

// 优雅退出处理
process.on('SIGTERM', () => {
  log('收到 SIGTERM 信号，开始优雅退出...');
  cleanupAndExit();
});

process.on('SIGINT', () => {
  log('收到 SIGINT 信号，开始优雅退出...');
  cleanupAndExit();
});

function cleanupAndExit() {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    timerManager.clearAll();
    log('定时器清理完成');

    const fallback = setTimeout(() => {
      log('退出等待超时，强制退出', LOG_TYPES.WARN);
      process.exit(1);
    }, 5000);
    io.close(() => {
      log('Socket.IO 服务器已关闭');
      try { flushEntryReceipts(); } catch (error) { handleError(error, 'flushEntryReceipts'); }
      // 关闭连接也会产生日志，最后一批写入回调完成后再结束进程。
      const finish = () => {
        clearTimeout(fallback);
        process.exit(0);
      };
      if (writingLogs) onLogsDrained = finish;
      else finish();
    });
  } catch (error) {
    handleError(error, 'cleanupAndExit');
    process.exit(1);
  }
}

// -------------------- 警告监听器 --------------------
// 警告监听器
process.on('warning', (warning) => {
  log(`${warning.name}: ${warning.message}`, LOG_TYPES.WARN);
  if (warning.stack) {
    log(`警告堆栈: ${warning.stack}`, LOG_TYPES.DEBUG);
  }
});

// ==================== 14. 服务器监听 ====================
const PORT = 41013;

// 服务器启动时，创建当天的收益记录文件（如果不存在）
function initGainRecordsFile() {
  try {
    // 使用通用函数获取或创建收益记录
    getOrCreateGainRecords(getTodayDateStr());
  } catch (error) {
    log(`初始化收益记录文件失败: ${error.message}`, LOG_TYPES.ERROR);
    throw error;
  }
}

startServer().then(() => {
  initGainRecordsFile();
  loadGainReportKeys();
  setInterval(cleanupRemoteTransfers, 30000).unref();
  setupDailyOfflineTask();
  setupScheduledRestart();
  server.listen(PORT, '0.0.0.0', () => log(`服务器运行于 http://0.0.0.0:${PORT}`));
}).catch(error => {
  handleError(error, 'startServer');
  process.exit(1);
});
