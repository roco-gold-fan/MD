#!/usr/bin/env bash
#
# 明应开物（ColaMD）在 Ubuntu 云主机上的安装脚本。
#
# 前提：代码已经放到 /opt/colamd（含本 deploy 目录），以 root 或 sudo 执行：
#   sudo bash /opt/colamd/deploy/deploy.sh
#
# 它做的事：建系统用户 → 写环境配置（首次自动生成 JWT_SECRET）→ npm ci
# → 构建网页版 → 安装 systemd unit → 启动并轮询健康检查。
#
# 幂等：重复执行不会重新生成 env，也不会覆盖已有数据目录。
# 对大梦零接触：不碰 /opt/dameng、pm2、5000、5432，也不升级系统 node。

set -euo pipefail

APP_DIR=/opt/colamd
RUN_USER=colamd
DATA_DIR=/var/lib/colamd/data
ENV_FILE=/etc/colamd/env
SERVICE_NAME=colamd
PORT=8787

if [ ! -f "$APP_DIR/package.json" ]; then
  echo "未找到 $APP_DIR/package.json。请先把代码放到 $APP_DIR 再执行本脚本。"
  exit 1
fi

# 1. node 必须是 20+（这台机器是 v20.20.2，满足；不要在这里升级 node）。
if ! node -e 'const maj = Number(process.versions.node.split(".")[0]); process.exit(maj >= 20 ? 0 : 1)'; then
  echo "需要 Node.js 20+，当前是 $(node -v)。"
  exit 1
fi

# 2. 独立系统用户与目录。
if ! id -u "$RUN_USER" >/dev/null 2>&1; then
  useradd --system --home-dir /var/lib/colamd --shell /usr/sbin/nologin "$RUN_USER"
fi
mkdir -p "$DATA_DIR" /etc/colamd
chown -R "$RUN_USER:$RUN_USER" /var/lib/colamd "$APP_DIR"
chmod 750 /var/lib/colamd

# 3. 环境配置：只在首次生成，之后保留（JWT_SECRET 变了会让所有登录态失效）。
if [ ! -f "$ENV_FILE" ]; then
  JWT_SECRET=$(node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))')
  cat > "$ENV_FILE" <<EOF
NODE_ENV=production
PORT=$PORT
HOST=127.0.0.1
DATA_DIR=$DATA_DIR
WEB_ROOT=$APP_DIR/dist-webapp
# 上子域后改成 https://cola.<你的域名>，不要长期留 *
CORS_ORIGIN=*
JWT_SECRET=$JWT_SECRET
# AI 改写的全局兜底配置，不配就不启用（用户仍可在网页里自己配）：
# AGENT_BASE_URL=https://api.example.com/v1
# AGENT_API_KEY=sk-...
# AGENT_MODEL=gpt-4o-mini
EOF
  chmod 600 "$ENV_FILE"
  chown "$RUN_USER:$RUN_USER" "$ENV_FILE"
  echo "已生成 $ENV_FILE（含随机 JWT_SECRET）"
fi

# 4. 装依赖、构建网页版，全部以 colamd 身份执行。
#
# 镜像源可由 NPM_REGISTRY 覆盖：默认用腾讯云内网镜像，比公共 npmmirror 稳
# （2026-11-09 实测 npmmirror 自己 500，ER_NO_SUCH_TABLE）。
# ELECTRON_SKIP_BINARY_DOWNLOAD=1：服务器只跑网页版，用不到 Electron 二进制，
# 不跳过会白拉一百多 MB，还可能在无桌面环境的 postinstall 上失败。
NPM_REGISTRY=${NPM_REGISTRY:-https://mirrors.cloud.tencent.com/npm/}
sudo -u "$RUN_USER" -H bash -lc \
  "cd '$APP_DIR' && npm config set registry '$NPM_REGISTRY' && ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci && npm run build:webapp"

# 5. 安装 systemd unit 并启动。
cp "$APP_DIR/deploy/colamd.service" "/etc/systemd/system/$SERVICE_NAME.service"
systemctl daemon-reload
# 必须 restart，不能只用 enable --now：
# enable --now 对**已经在跑**的服务是空操作，进程里还是旧代码，
# 新铺上去的代码不会生效（部署完 systemctl status 显示的还是几天前的启动时间）。
systemctl enable "$SERVICE_NAME"
systemctl restart "$SERVICE_NAME"

# 6. 健康检查：最多等 30 秒。
echo "等待服务就绪…"
for _ in $(seq 1 30); do
  if curl -fsS "127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then
    echo "服务已就绪："
    curl -s "127.0.0.1:$PORT/api/health"
    echo
    exit 0
  fi
  sleep 1
done

echo "健康检查未通过。看日志：journalctl -u $SERVICE_NAME -n 80 --no-pager"
exit 1
