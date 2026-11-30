FROM node:22-alpine
WORKDIR /app
COPY server.js ./
COPY lib ./lib
COPY public ./public
ENV PORT=3000 HOST=0.0.0.0
EXPOSE 3000
VOLUME /app/data
CMD ["node", "server.js"]
