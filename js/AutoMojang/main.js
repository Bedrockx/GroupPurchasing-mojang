(async function () {
    // 读取配置
    const commandType = settings.commandType || "自动上线";
    const param1 = settings.param1 || "";
    const param2 = settings.param2 || "";
    const param3 = settings.param3 || "";
    const param4 = settings.param4 || false;
    
    let commandData = {
        "mojiang-command": true
    };
    
    switch (commandType) {
        case "自动上线":
            commandData.command = "online";
            commandData.params = {
                "username": param1,  // 游戏名称
                "uid": param2,       // uid
                "room": param3,      // 目标房间
                "notHost": param4    // 是否不当房主
            };
            if (settings.roomType === '盗罐') {
                const uid = String(param2).trim();
                if (!/^\d{8,10}$/.test(uid) || uid !== String(await genshin.uid())) throw Error('盗罐上线 UID 与游戏不符');
                commandData.params = { username: param1, uid, room: param3, roomType: 'jar',
                    hostOnly: settings.hostOnly === true || settings.hostOnly === 'true' };
                commandData.batchId = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
                if (settings.waitDragon?.trim()) {
                    commandData['command*'] = 'start-dragon';
                    commandData['params*'] = { dragonName: settings.waitDragon.trim() };
                }
            }
            break;
            
        case "启动一条龙":
            commandData.command = "start-dragon";
            commandData.params = {
                "dragonName": param1  // dragonName
            };
            break;
            
        case "向服务端发送信息":
            commandData.command = "send-message";
            commandData.params = {
                "content": param1  // 消息内容
            };
            break;
            
        case "关闭进程":
            commandData.command = "close-process";
            commandData.params = {
                "process": param1  // 进程类型（BGI/原神）
            };
            break;
    }
    
    // 转换为JSON字符串
    const jsonString = JSON.stringify(commandData, null, 2);
    
    // 写入文件
    try {
        if (typeof file.ReadTextSync === 'function') {
            for (let attempt = 0; ; attempt++) {
                const prior = file.ReadTextSync('command.json');
                if (/^\s*\{\s*\}\s*$/.test(prior)) break;
                if (!prior?.trim() && typeof file.IsExists === 'function' && !file.IsExists('command.json')) break;
                if (attempt >= 100) throw Error('上一条指令尚未签收，已保留原指令');
                await sleep(200);
            }
        }
        if (file.WriteTextSync('command.json', jsonString) === false) throw new Error('command.json 写入失败');
        log.info(`成功生成命令文件: command.json`);
        log.info(`命令类型: ${commandType}`);
        log.info(`生成的命令内容: ${jsonString}`);
    } catch (error) {
        log.error(`写入命令文件失败: ${error.message}`);
    }
}())
