@echo off
setlocal
chcp 65001 > nul
pushd "%~dp0" || exit /b 1
call :run
set "result=%errorlevel%"
popd
exit /b %result%

:run
echo Starting build process...
echo.
echo Step 1: Cleaning dist directory...
node ".\clean-build.cjs" build
if errorlevel 1 (
    echo Cannot prepare dist directory
    pause
    exit /b 1
)
echo.
echo Step 2: Running npm run build...
echo Please wait, this may take several minutes...
echo Current directory: "%cd%"
echo Running command: npm run build
call npm run build
if errorlevel 1 (
    echo npm run build failed
    echo Please check the npm output above for details
    pause
    exit /b 1
)
echo npm run build completed successfully
echo.
echo Build process completed successfully
echo You can find the built files in the dist directory
pause
exit /b 0
