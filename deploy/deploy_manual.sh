#!/usr/bin/env bash
#
# 明应开物（ColaMD）一键安装脚本。
#
# 用法（服务器上，root 或 sudo）：
#   sudo bash /tmp/deploy_colamd.sh /tmp/colamd-deploy.tar.gz
#
# 注意：脚本名别用 deploy_manual.sh —— 装大梦时 /tmp 里可能已经躺着一份同名脚本，
# 会被覆盖或反过来覆盖别人，看起来像"跑的是这个、实际跑的是那个"。本脚本第一行会打印
# 标题和安装目录 /opt/colamd，用来肉眼确认跑对了没有。
#
# 做的事：建用户 → 解包到 /opt/colamd → 首次生成 /etc/colamd/env（含随机 JWT_SECRET）
#        → npm ci → 构建网页版 → 装 systemd unit → 启动 → 轮询 /api/health。
#
# 幂等：重复执行不重新生成 env，不覆盖 /var/lib/colamd/data。
# 隔离：只碰 /opt/colamd、/var/lib/colamd、/etc/colamd、colamd.service，
#       不碰同机的 /opt/dameng、pm2、5000 端口，也不升级系统 node。

set -euo pipefail

PKG="${1:-/tmp/colamd-deploy.tar.gz}"
APP_DIR=/opt/colamd
RUN_USER=colamd
DATA_DIR=/var/lib/colamd/data
ENV_FILE=/etc/colamd/env
SERVICE_NAME=colamd
PORT=8787
# 服务器上只用网页版，用不到 Electron 二进制；跳过能省一百多 MB，也避开无桌面环境的 postinstall 失败。
NPM_REGISTRY="${NPM_REGISTRY:-https://mirrors.cloud.tencent.com/npm/}"

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }

# ── 0. 前置检查 ────────────────────────────────────────────────
printf '\033[1m明应开物（ColaMD）安装脚本\033[0m\n'
echo "安装包：$PKG"
echo "安装目录：$APP_DIR   端口：$PORT"
echo "（若上面显示的是 /opt/dameng，说明执行到的是大梦的脚本，不是这份）"

if [ "$(id -u)" != "0" ]; then
  echo "请用 sudo 执行：sudo bash $0 $PKG"
  exit 1
fi

if [ ! -f "$PKG" ]; then
  echo "找不到安装包：$PKG"
  echo "先在本机上传：scp colamd-deploy.tar.gz <用户>@<主机>:/tmp/"
  exit 1
fi

# 把这个包的指纹打出来。
#
# 为什么要打：传错包是这里最容易犯、也最难发现的错——新旧两个包大小几乎一样
# （4268 KB vs 4272 KB），scp 界面上看不出来，跑完脚本也一切正常，
# 只是新代码没上去。有指纹就能一眼核对，不用回头猜。
if command -v sha256sum >/dev/null 2>&1; then
  echo "包 SHA256：$(sha256sum "$PKG" | cut -d' ' -f1)"
fi

# 防止传错包：明应开物包里一定有 src/server/index.ts，大梦的包里没有。
# 别写成 `tar tzf "$PKG" | grep -q ...`：本脚本开了 pipefail，grep -q 一命中就退出，
# tar 收到 SIGPIPE（141），整条管道会被判失败，真包也会被误判成假包。
PKG_FILES=$(tar tzf "$PKG" 2>/dev/null || true)
case "$PKG_FILES" in
  *src/server/index.ts*) ;;
  *)
    echo "这个包不是明应开物的安装包（里面没有 src/server/index.ts，共 $(printf '%s' "$PKG_FILES" | wc -l) 个条目）。"
    echo "期望的是本机 D:\\MD\\colamd-deploy.tar.gz，别误用 dameng-deploy.tar.gz。"
    exit 1
    ;;
esac


if ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)'; then
  echo "需要 Node.js 20+，当前是 $(node -v)。仅升级 node 需谨慎：同机其他 node 服务会一起受影响。"
  exit 1
fi

# ── 1. 独立系统用户与目录 ────────────────────────────────────
say "[1/6] 准备用户与目录"
if ! id -u "$RUN_USER" >/dev/null 2>&1; then
  useradd --system --home-dir /var/lib/colamd --shell /usr/sbin/nologin "$RUN_USER"
  echo "已创建系统用户 $RUN_USER"
fi
mkdir -p "$APP_DIR" "$DATA_DIR" /etc/colamd

# ── 2. 解包（只覆盖代码，不碰数据目录） ───────────────────────
say "[2/6] 解包到 $APP_DIR"
tar xzf "$PKG" -C "$APP_DIR" --strip-components=1 --overwrite
if [ ! -f "$APP_DIR/package.json" ]; then
  echo "解包后找不到 $APP_DIR/package.json，安装包结构不对。"
  exit 1
fi
chown -R "$RUN_USER:$RUN_USER" "$APP_DIR"
chown -R "$RUN_USER:$RUN_USER" /var/lib/colamd
chmod 750 /var/lib/colamd

# ── 3. 环境变量（只在首次生成） ──────────────────────────────
say "[3/6] 环境配置 $ENV_FILE"
if [ ! -f "$ENV_FILE" ]; then
  JWT_SECRET=$(node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))')
  cat > "$ENV_FILE" <<EOF
NODE_ENV=production
PORT=$PORT
# 只绑本机，外网由 nginx 转发；若想先用 IP:8787 直接访问，改成 0.0.0.0 并在安全组放行
HOST=127.0.0.1
DATA_DIR=$DATA_DIR
WEB_ROOT=$APP_DIR/dist-webapp
# 上域名后改成 https://<你的域名>，不要长期留 *
CORS_ORIGIN=*
JWT_SECRET=$JWT_SECRET
# AI 改写的全局兜底（三行都填才生效；用户也能在网页里自己配）
# AGENT_BASE_URL=https://api.example.com/v1
# AGENT_API_KEY=sk-...
# AGENT_MODEL=gpt-4o-mini
EOF
  chmod 600 "$ENV_FILE"
  chown "$RUN_USER:$RUN_USER" "$ENV_FILE"
  echo "已生成（含随机 JWT_SECRET，之后不要再改，改了所有人要重新登录）"
else
  echo "已存在，保留不动"
fi

# ── 4. 装依赖并构建 ─────────────────────────────────────────
say "[4/6] npm ci + 构建网页版（全部以 $RUN_USER 身份执行）"
sudo -u "$RUN_USER" -H bash -lc \
  "cd '$APP_DIR' && npm config set registry '$NPM_REGISTRY' && ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci && npm run build:webapp"

if [ ! -f "$APP_DIR/dist-webapp/index.html" ]; then
  echo "构建产物缺失：$APP_DIR/dist-webapp/index.html 不存在。"
  exit 1
fi

# ── 5. systemd unit ────────────────────────────────────────
say "[5/6] 安装 systemd 服务 $SERVICE_NAME"
cat > "/etc/systemd/system/$SERVICE_NAME.service" <<EOF
[Unit]
Description=MingYingKaiWu web server (ColaMD)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$RUN_USER
Group=$RUN_USER
WorkingDirectory=$APP_DIR
EnvironmentFile=$ENV_FILE
# 用系统 node 20 下的 tsx 直接跑源码，不引入第二份 node，也不用先编译服务端
ExecStart=$APP_DIR/node_modules/.bin/tsx src/server/index.ts
Restart=on-failure
RestartSec=5

# 服务端收到 SIGTERM 会先关 WebSocket、再让 PGlite 落盘；给足 90 秒，
# 超时被 SIGKILL 会打坏 PGlite 数据目录。
KillSignal=SIGTERM
TimeoutStopSec=90

# 资源上限：同机还有别的服务，别让它抢光 CPU/内存
MemoryMax=2G
CPUQuota=200%

PrivateTmp=true
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/colamd

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
# 必须 restart，不能只用 enable --now：
# enable --now 对**已经在跑**的服务是空操作，进程里还是旧代码，
# 新铺上去的代码不会生效（部署完 systemctl status 显示的还是几天前的启动时间）。
systemctl enable "$SERVICE_NAME"
systemctl restart "$SERVICE_NAME"

# 记下这次启动的主进程 PID，部署结束时核对它没变。
# 变了才说明新代码真的在跑；没变就是重启没生效，后面装再新也没用。
EXPECTED_PID=$(systemctl show -p MainPID --value "$SERVICE_NAME")
echo "本次启动的 MainPID：$EXPECTED_PID"

# ── 6. 健康检查 ────────────────────────────────────────────
say "[6/6] 等待服务就绪"
for i in $(seq 1 40); do
  if curl -fsS "127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then
    echo "服务已就绪："
    curl -s "127.0.0.1:$PORT/api/health"
    echo
    # 核对进程确实是刚重启的：PID 与重启后记下的对不上，
    # 说明这次部署没生效，跑的还是老代码。
    CURRENT_PID=$(systemctl show -p MainPID --value "$SERVICE_NAME")
    if [ "$CURRENT_PID" != "$EXPECTED_PID" ]; then
      echo "警告：主进程 PID 变了（$EXPECTED_PID → $CURRENT_PID），"
      echo "      说明服务在健康检查期间又重启过，看一下日志：journalctl -u $SERVICE_NAME -n 50 --no-pager"
    else
      echo "进程已确认重启（MainPID $CURRENT_PID），新代码在跑。"
    fi
    cat <<EOF

接下来做外网入口（有域名时）：
  1) nginx 新增一个 server 块，proxy_pass http://127.0.0.1:$PORT;（要带 Upgrade / Connection 头，WebSocket 才通）
  2) sudo sed -i 's|CORS_ORIGIN=.*|CORS_ORIGIN=https://<你的域名>|' $ENV_FILE
  3) sudo systemctl restart $SERVICE_NAME

常用运维：
  systemctl status $SERVICE_NAME
  journalctl -u $SERVICE_NAME -f
  升级：本机重新打包 → scp → 再跑一遍本脚本（env 与数据不动）

EOF
    exit 0
  fi
  sleep 1
done

echo "健康检查未通过。看日志：journalctl -u $SERVICE_NAME -n 80 --no-pager"
exit 1