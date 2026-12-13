# API for local development (docker compose). The source folder is mounted over /app,
# so code changes reload through nodemon; node_modules stay inside the container (Linux builds of bcrypt).
FROM node:22-bookworm-slim

WORKDIR /app

RUN npm install -g nodemon@3

COPY package.json package-lock.json ./
RUN npm ci

COPY . .

EXPOSE 3001
# -L (polling): file-change events don't reach containers from a Windows/macOS mounted folder
CMD ["nodemon", "-L", "app.js"]
