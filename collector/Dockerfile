FROM node:22-alpine
WORKDIR /app
# 看板页面不入库 需要时把 dashboard.html 挂载到 /app/dashboard.html
COPY server.js ./
ENV HOST=0.0.0.0 PORT=8787 COLLECTOR_DATA_DIR=/data
VOLUME ["/data"]
EXPOSE 8787
CMD ["node", "server.js"]
