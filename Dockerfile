FROM node:24-alpine
WORKDIR /app
COPY --chown=node:node . .
USER node
ENV NODE_ENV=production
ENV PORT=8080
EXPOSE 8080
CMD ["node", "server/http.mjs"]
