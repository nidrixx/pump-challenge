FROM node:22-slim

WORKDIR /app

COPY package.json package-lock.json* ./
RUN if [ -f package-lock.json ]; then npm ci --omit=dev; else npm install --omit=dev; fi

COPY . .

ENV NODE_ENV=production
ENV HOST=0.0.0.0

RUN mkdir -p /app/data

EXPOSE 3000

CMD ["npm", "start"]
