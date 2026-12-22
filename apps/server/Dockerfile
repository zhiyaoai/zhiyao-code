FROM python:3.11-slim

WORKDIR /app

# 时区与基础工具（健康检查依赖 python urllib，无需额外安装）
ENV TZ=Asia/Shanghai \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1

# 先装依赖（利用层缓存）
COPY apps/server/requirements.txt ./requirements.txt
RUN pip install --no-cache-dir -r requirements.txt

# 业务代码
COPY apps/server/app ./app

ENV APP_ENV=production

EXPOSE 8000

# 生产环境用单 worker：
# 当前 Key 池/限流为进程内存态，多 worker 会导致计数失真，
# 接入 Redis 共享态之前固定 1 worker。
#
# --proxy-headers：采信 Nginx 传来的 X-Forwarded-For / X-Forwarded-Proto，
#   否则审计日志与登录限流记录的 IP 全是容器内网地址，生产排查会失真。
# --forwarded-allow-ips=*：docker-compose 里 server 只用 expose 不发布端口，
#   唯一入口是同网络的 Nginx，因此信任该网段是安全的。
#   ⚠️ 若将来把 8000 端口直接暴露给公网，必须改成具体网段，否则客户端可伪造来源 IP。
#
# 注：exec form 必须写成单行合法 JSON，不能用反斜杠续行。
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "1", "--proxy-headers", "--forwarded-allow-ips=*", "--no-access-log"]
