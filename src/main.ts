import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { ConfigService } from '@nestjs/config';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import { ValidationPipe } from '@nestjs/common';
import { TimezoneInterceptor } from './common/interceptors/timezone.interceptor';
import { MaterialCostVisibilityInterceptor } from './common/interceptors/material-cost-visibility.interceptor';

process.env.TZ =
  String(process.env.APP_TIMEZONE || '').trim() || 'America/Guayaquil';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  app.useBodyParser('json', { limit: '30mb' });
  app.enableCors({ origin: true, credentials: true });
  const config = app.get(ConfigService);

  const port = Number(config.get('PORT') || 3000);
  const basePath = String(config.get('BASE_PATH') || '').trim(); // /kpi_security
  const globalPrefix = basePath.replace(/^\//, '').replace(/\/$/, ''); // kpi_security

  if (globalPrefix) app.setGlobalPrefix(globalPrefix);

  const swaggerConfig = new DocumentBuilder()
    .setTitle(globalPrefix || 'API')
    .setDescription('API Documentation')
    .setVersion('1.0.0')
    .addBearerAuth(
      {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        name: 'Authorization',
        in: 'header',
      },
      'inventory', // ✅ nombre del security scheme
    )
    .build();

  const document = SwaggerModule.createDocument(app, swaggerConfig);

  // ✅ Swagger SIEMPRE en /<prefix>/docs
  const swaggerPath = globalPrefix ? `${globalPrefix}/docs` : 'docs';
  SwaggerModule.setup(swaggerPath, app, document);
  app
    .getHttpAdapter()
    .get(
      globalPrefix ? `/${globalPrefix}/docs-json` : '/docs-json',
      (_req, res: any) => {
        res.setHeader('Content-Type', 'application/json');
        res.send(document);
      },
    );
  app.useGlobalInterceptors(
    new TimezoneInterceptor(),
    new MaterialCostVisibilityInterceptor(),
  );
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  // No se anuncia disponibilidad antes de que Nest inicialice los gateways.
  let ready = false;
  app.getHttpAdapter().get(globalPrefix ? `/${globalPrefix}/live/ready` : '/live/ready', (_req, res) => {
    app.getHttpAdapter().setHeader(res, 'Cache-Control', 'no-store');
    app.getHttpAdapter().reply(res, undefined, ready ? 204 : 503);
  });
  // Retire only upgraded connections. Socket.IO reconnects to the new instance.
  if (process.env.KPI_RELEASE_DIR) {
    const sockets = new Set<import('node:stream').Duplex>();
    app.getHttpServer().on('upgrade', (_req: unknown, socket: import('node:stream').Duplex) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    process.once('SIGUSR2', () => {
      for (const socket of sockets) socket.destroy();
    });
  }
  await app.listen(port, '127.0.0.1');
  ready = true;
  process.once('SIGTERM', () => { ready = false; void app.close(); });
}
bootstrap();
