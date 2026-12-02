FROM node:22-alpine
WORKDIR /app
COPY *.mjs package.json ./
CMD ["node","bot.mjs"]
