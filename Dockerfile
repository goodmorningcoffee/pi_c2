# For an always-on Linux computer. On a Mac or Windows run pi-c2 directly: see the README.
FROM node:24-slim
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY bin ./bin
COPY server ./server
COPY setup ./setup
COPY public ./public
ENV NODE_ENV=production PI_C2_HOME=/data PI_C2_SECRETS=file PI_C2_DOCKER=1
USER node
CMD ["node", "bin/pi-c2.js", "--service"]
