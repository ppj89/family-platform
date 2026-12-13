FROM golang:1.27.5-alpine AS build
WORKDIR /src
COPY go.mod go.sum* ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/family-api ./cmd/api

FROM build AS test
RUN go test ./...

FROM alpine:3.25
RUN apk add --no-cache su-exec && addgroup -S app && adduser -S app -G app
WORKDIR /app
COPY --from=build /out/family-api /app/family-api
RUN mkdir -p /app/uploads /app/db-backup-control && chown -R app:app /app
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=5s --retries=5 CMD wget -qO- http://127.0.0.1:8080/api/health || exit 1
# The mounted Firebase key is readable by root only; hand the app user a copy.
ENTRYPOINT ["sh", "-c", "chown -R app:app /app/uploads /app/db-backup-control && if [ -f \"$APP_FIREBASE_SERVICE_ACCOUNT_PATH\" ]; then install -m 400 -o app -g app \"$APP_FIREBASE_SERVICE_ACCOUNT_PATH\" /app/firebase-service-account.json && export APP_FIREBASE_SERVICE_ACCOUNT_PATH=/app/firebase-service-account.json; fi && exec su-exec app /app/family-api"]
