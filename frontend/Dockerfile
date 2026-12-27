FROM node:20-alpine AS builder
WORKDIR /app
ARG VITE_API_URL=http://localhost:3000
ARG VITE_CARTO_VECTOR_STYLE_URL=
ARG VITE_CARTO_RASTER_TILE_URL=
ARG VITE_CARTO_API_KEY=
ENV VITE_API_URL=$VITE_API_URL
ENV VITE_CARTO_VECTOR_STYLE_URL=$VITE_CARTO_VECTOR_STYLE_URL
ENV VITE_CARTO_RASTER_TILE_URL=$VITE_CARTO_RASTER_TILE_URL
ENV VITE_CARTO_API_KEY=$VITE_CARTO_API_KEY
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM nginx:1.27-alpine AS runner
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=builder /app/dist /usr/share/nginx/html
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
