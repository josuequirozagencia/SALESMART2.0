import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { AuthModule } from '../auth';
import { OrganizationsModule } from '../organizations';
import { PushModule } from '../push';
import { RealtimeInterceptor } from './realtime.interceptor';
import { RealtimeService } from './realtime.service';
import { TypingBus } from './typing.bus';

@Module({
  imports: [AuthModule, OrganizationsModule, PushModule],
  providers: [RealtimeService, TypingBus, { provide: APP_INTERCEPTOR, useClass: RealtimeInterceptor }],
  exports: [RealtimeService, TypingBus],
})
export class RealtimeModule {}
