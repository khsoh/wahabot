FROM node:26-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev

COPY *.js ./
USER node
ENTRYPOINT [ "sh", "-c", "chown -R node:node /app/polldb /app/liddb /app/data /shared-tmp && exec su-exec node \"$@\"", "--"]
CMD ["node", "server.js"]

