FROM node:26-alpine
WORKDIR /app
COPY package*.json ./

# Create DB directory and give ownership to built-in 'node' user
RUN mkdir -p /app/liddb && chown -R node:node /app/liddb
RUN mkdir -p /app/polldb && chown -R node:node /app/polldb

# Create shared-tmp directory and give ownership to built-in 'node' user
RUN mkdir -p /shared-tmp && chmod 755 /shared-tmp && chown -R node:node /shared-tmp
RUN mkdir -p /app/data && chown -R node:node /app/data

RUN npm ci --omit=dev
COPY *.js ./
USER node
CMD ["node", "server.js"]

