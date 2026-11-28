# 瞬乐 Web —— 单文件 Node 服务（静态托管 + 反向代理）
# 仅依赖 Node 内置模块，无外部 npm 依赖
FROM node:20-alpine

# 容器内工作目录
WORKDIR /app

# 以非 root 用户运行
RUN addgroup -S appgroup && adduser -S appuser -G appgroup

# 拷贝应用代码与静态资源
COPY server.mjs ./
COPY index.html favicon.png ./
COPY open/ ./open/

# 运行时权限
RUN chown -R appuser:appgroup /app
USER appuser

# 端口由平台/环境变量 PORT 注入；代码默认 27111，这里仅作声明
ENV PORT=27111
ENV HOST=0.0.0.0
EXPOSE 27111

# 健康探针：/ping
CMD ["node", "server.mjs"]
