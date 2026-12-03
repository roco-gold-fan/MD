# 明应开物（ColaMD）云主机部署

在一台已经跑着「大梦」（Next.js，pm2:5000，nginx 反代）的 Ubuntu 22.04 上，
把明应开物网页版部署成一个**独立用户、独立端口、独立数据目录、systemd 托管**的服务。
不引入 Docker，不碰大梦的任何文件和进程。

## 隔离边界

| 维度 | 大梦（不动） | 明应开物（本次） |
| --- | --- | --- |
| 系统用户 | 现有用户 | `colamd`（nologin） |
| 端口 | 5000（应用）、5432（PG） | 8787，只绑 127.0.0.1 |
| 代码目录 | `/opt/dameng` | `/opt/colamd` |
| 数据目录 | PostgreSQL 14 | PGlite：`/var/lib/colamd/data` |
| 进程管理 | pm2 | systemd（`colamd.service`） |
| 外网入口 | 现有 nginx server 块 | nginx 新增一个 server_name |

## 0. 快速部署（2026-11-12 这一版）

本机已经打好包：`D:\MD\colamd-deploy.tar.gz`（4.1 MB，含明仔改写机器人与思考过程剔除）。

**第一步：传到服务器**

```powershell
scp D:\MD\colamd-deploy.tar.gz ubuntu@43.142.77.38:/tmp/
```

**第二步：在服务器上安装**（一条命令做完：建用户 → 解包 → 写 env → 装依赖 → 构建 → systemd → 健康检查）

```bash
sudo bash /tmp/deploy_colamd.sh /tmp/colamd-deploy.tar.gz
```

> `deploy_colamd.sh` 就是本目录的 `deploy_manual.sh`，改个名传到 `/tmp/`。
> 改名是为了不跟 `/tmp` 里可能躺着的同名脚本互相覆盖（装大梦时用过这个名字）。
> 脚本第一行会打印标题和安装目录，**确认显示的是 `/opt/colamd` 不是 `/opt/dameng`**。

**第三步：验证**

```bash
curl -s 127.0.0.1:8787/api/health     # 期望 {"ok":true,...}
sudo systemctl status colamd --no-pager
pm2 list                               # 大梦仍在，uptime 没断
```

**第四步：外网入口**（有域名时）

1. DNS 加解析：`cola.<你的域名>` → `43.142.77.38`；
2. nginx 加一个 server 块（模板见 `nginx-cola.conf.example`，证书用 1Panel 或 certbot 签）；
3. `sudo nginx -t` 通过后 `sudo systemctl reload nginx`；
4. 改 CORS 并重启：

```bash
sudo sed -i 's|CORS_ORIGIN=.*|CORS_ORIGIN=https://cola.<你的域名>|' /etc/colamd/env
sudo systemctl restart colamd
```

**只想先用 IP 访问**：把 env 里的 `HOST=127.0.0.1` 改成 `HOST=0.0.0.0`，然后在云厂商安全组放行 8787。
但这样 API Key 是明文过公网的，**只适合临时试，正式用必须上 HTTPS**。

## 部署步骤（完整版）

### 1. 本机把代码传上去

在 Windows PowerShell 里（不含依赖、数据目录和构建产物）：

```powershell
# 先在云主机建好目录
ssh ubuntu@<云主机> 'sudo mkdir -p /opt/colamd && sudo chown -R ubuntu:ubuntu /opt/colamd'

# 打包源码（排除会带偏的目录）
Compress-Archive -Path D:\MD\ColaMD\* -DestinationPath $env:TEMP\colamd-src.zip `
  -Force
scp $env:TEMP\colamd-src.zip ubuntu@<云主机>:/tmp/
ssh ubuntu@<云主机> 'cd /opt/colamd && unzip -oq /tmp/colamd-src.zip && rm /tmp/colamd-src.zip'
```

> 注意：如果压缩时把本机的 `node_modules`、`.colamd-data`、`dist-webapp` 带了上去，
> 先在云主机删掉，否则会混入 Windows 版依赖和本机数据。

### 2. 执行安装脚本

```bash
ssh ubuntu@<云主机>
sudo bash /opt/colamd/deploy/deploy.sh
```

脚本会建用户、生成 `/etc/colamd/env`（含随机 `JWT_SECRET`）、`npm ci`、
`npm run build:webapp`、安装并启动 `colamd.service`，最后轮询健康检查。
看到 `{"ok":true,...}` 就是成功。

### 3. 先验证内网与隔离

```bash
curl -s 127.0.0.1:8787/api/health          # 明应开物 200
pm2 list                                    # 大梦仍在，uptime 没断
sudo ss -ltnp | grep -E ':8787|:5000'       # 两个端口分属两个用户
sudo -u colamd cat /opt/dameng/package.json # 应当 Permission denied
sudo systemctl restart colamd
curl -I http://127.0.0.1:5000               # 大梦不受影响
```

### 4. 需要外网访问时：加 nginx 子域

1. DNS 加一条解析，例如 `cola.example.com → 云主机 IP`；
2. 参考 `nginx-cola.conf.example` 写一个新 server 块（证书可用 1panel 或 certbot 签发）；
3. `sudo nginx -t` 通过后再 `sudo systemctl reload nginx`；
4. 把 `/etc/colamd/env` 里的 `CORS_ORIGIN` 改成 `https://cola.example.com`，
   `sudo systemctl restart colamd`。

不要挂在子路径（如 `/cola/`）下：网页版资源是相对路径，文档深链接 `/d/<uuid>`
会跟着错位，容易白屏。

## 日常运维

```bash
sudo systemctl status colamd          # 状态
journalctl -u colamd -f               # 实时日志
sudo systemctl restart colamd         # 重启（升级代码后）
sudo systemctl stop colamd            # 停服（PGlite 会优雅落盘）
```

升级流程：把新代码覆盖到 `/opt/colamd` → `sudo bash deploy/deploy.sh`
（脚本幂等，env 与数据不动）→ 健康检查通过即可。

## 备份

PGlite 必须停服再打包，运行中拷会得到半写 WAL：

```bash
sudo systemctl stop colamd
sudo tar czf /root/colamd-data-$(date +%F).tgz -C /var/lib/colamd data
sudo systemctl start colamd
```

## 回滚 / 卸载

```bash
sudo systemctl disable --now colamd
sudo rm /etc/systemd/system/colamd.service
sudo rm -rf /opt/colamd /var/lib/colamd /etc/colamd
# 若加过 nginx server 块，删掉对应文件后 nginx -t && systemctl reload nginx
```

大梦不引用上述任何路径，卸载后无残留依赖。

## 三条红线

1. 不用 `pkill -9 node`、`pm2 restart all`——两个产品都是 node 进程，会一起被杀；
2. 不升级系统 node——大梦的 next-server 跑在它上面，v20.20.2 已满足明应开物；
3. 不 `kill -9` 明应开物——PGlite 半写会坏库，停止只走 `systemctl stop`。
