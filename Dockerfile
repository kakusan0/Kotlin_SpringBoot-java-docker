FROM eclipse-temurin:25-jdk AS builder

WORKDIR /workspace

COPY mvnw pom.xml lombok.config ./
COPY .mvn .mvn
COPY frontend frontend
COPY src src

RUN sed -i 's/\r$//' mvnw && sh ./mvnw -B -DskipTests package

FROM eclipse-temurin:25-jre

WORKDIR /app

# Run as non-root for better container security defaults.
RUN useradd --create-home --uid 10001 appuser

COPY --from=builder /workspace/target/app-0.0.1-SNAPSHOT.jar /app/app.jar
RUN chown -R appuser:appuser /app

USER appuser

EXPOSE 8080

ENTRYPOINT ["java", "-Djava.net.preferIPv4Stack=true", "-XX:MaxRAMPercentage=75", "-XX:InitialRAMPercentage=25", "-jar", "/app/app.jar"]
