FROM node:22-slim
ENV NODE_ENV=production TZ=Asia/Taipei DATA_DIR=/data PORT=3000
WORKDIR /app
COPY . .
VOLUME /data
EXPOSE 3000
HEALTHCHECK --interval=30s CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "--disable-warning=ExperimentalWarning", "server.js"]
