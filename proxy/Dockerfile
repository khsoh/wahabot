FROM node:26-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev

# Create directories and give ownership to built-in 'node' user
RUN mkdir -p /app/polldb /app/liddb /app/data /shared-tmp \
  && chown -R node:node /app/polldb /app/liddb /app/data /shared-tmp

COPY *.js ./
USER node
CMD ["node", "server.js"]

