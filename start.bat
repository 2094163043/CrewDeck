@echo off
chcp 65001 >nul
setlocal EnableExtensions
rem 切换到脚本所在目录，避免双击时工作目录不正确。
cd /d "%~dp0"

rem 禁止生成 Python 字节码，保持开源目录整洁。
set "PYTHONDONTWRITEBYTECODE=1"
if not defined HUB_HTTP_PORT set "HUB_HTTP_PORT=18880"

set "DRY_RUN=0"
if /i "%~1"=="--check" set "DRY_RUN=1"
if /i "%~1"=="--dry-run" set "DRY_RUN=1"

rem 依次尝试常见 Python 启动器，并排除 Windows Store 占位程序。
set "PYTHON_EXE="
set "PYTHON_ARGS="
py -3 -c "import sys; raise SystemExit(0 if sys.version_info >= (3,11) else 1)" >nul 2>&1
if not errorlevel 1 (
  set "PYTHON_EXE=py"
  set "PYTHON_ARGS=-3"
  goto python_ready
)
python -c "import sys; raise SystemExit(0 if sys.version_info >= (3,11) else 1)" >nul 2>&1
if not errorlevel 1 (
  set "PYTHON_EXE=python"
  goto python_ready
)
python3 -c "import sys; raise SystemExit(0 if sys.version_info >= (3,11) else 1)" >nul 2>&1
if not errorlevel 1 (
  set "PYTHON_EXE=python3"
  goto python_ready
)

echo [未找到 Python] 请安装 Python 3.11+，并在安装时勾选 Add python.exe to PATH。
pause
exit /b 1

:python_ready
if not exist "app.py" (
  echo [启动失败] 当前目录缺少 app.py，请保持启动脚本与项目文件在同一目录。
  pause
  exit /b 1
)
if not exist "requirements.txt" (
  echo [启动失败] 当前目录缺少 requirements.txt。
  pause
  exit /b 1
)

if "%DRY_RUN%"=="1" (
  echo [检测通过] Python 3.11+ 已就绪，项目文件完整。
  echo [检测通过] 默认工作台地址：http://127.0.0.1:%HUB_HTTP_PORT%
  exit /b 0
)

rem 虚拟环境不存在时先创建。
if not exist ".venv\Scripts\python.exe" (
  echo [准备环境] 正在创建虚拟环境……
  "%PYTHON_EXE%" %PYTHON_ARGS% -m venv .venv
  if errorlevel 1 (
    echo [环境创建失败] 请检查 Python 安装是否包含 venv 组件。
    pause
    exit /b 1
  )
)

rem 用依赖清单哈希判断是否需要增量安装，未变化时直接跳过 pip。
set "REQ_HASH="
for /f "delims=" %%H in ('".venv\Scripts\python.exe" -c "import hashlib,pathlib; print(hashlib.sha256(pathlib.Path('requirements.txt').read_bytes()).hexdigest())"') do set "REQ_HASH=%%H"
set "OLD_REQ_HASH="
if exist ".venv\.reqs.sha256" set /p OLD_REQ_HASH=<".venv\.reqs.sha256"

if not defined REQ_HASH (
  echo [启动失败] 无法计算 requirements.txt 的 SHA256。
  pause
  exit /b 1
)

if not exist ".venv\Scripts\python.exe" goto install_requirements
if not exist ".venv\.reqs.sha256" goto install_requirements
if /i not "%REQ_HASH%"=="%OLD_REQ_HASH%" goto install_requirements
goto requirements_ready

:install_requirements
echo [准备环境] 正在安装或更新依赖……
".venv\Scripts\python.exe" -m pip install -r requirements.txt
if errorlevel 1 (
  echo [依赖安装失败] 请检查网络连接后重新双击启动。
  pause
  exit /b 1
)
>".venv\.reqs.sha256" echo(%REQ_HASH%

:requirements_ready
echo [启动工作台] http://127.0.0.1:%HUB_HTTP_PORT%
rem 在后台等待健康接口，就绪后自动打开默认浏览器。
start "" powershell -NoProfile -WindowStyle Hidden -Command "for($i=0; $i -lt 30; $i++){try{$r=Invoke-WebRequest -UseBasicParsing 'http://127.0.0.1:%HUB_HTTP_PORT%/api/health' -TimeoutSec 1;if($r.StatusCode -eq 200){Start-Process 'http://127.0.0.1:%HUB_HTTP_PORT%';break}}catch{};Start-Sleep -Milliseconds 400}"

rem 前台运行服务，异常退出时保留窗口供用户查看报错。
".venv\Scripts\python.exe" app.py
if errorlevel 1 (
  echo [服务异常退出] 请保留当前窗口并查看上方错误信息。
  pause
  exit /b 1
)
exit /b 0
