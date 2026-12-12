import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsEnum, IsInt, IsOptional, IsString, Max, Min } from 'class-validator';
import { PositionStatus, SignalStatus } from '../generated/prisma/client';

export class LoginDto {
	@ApiProperty()
	@IsString()
	password: string;
}

export class PageQuery {
	@ApiPropertyOptional({ default: 1 })
	@IsOptional()
	@Type(() => Number)
	@IsInt()
	@Min(1)
	page = 1;

	@ApiPropertyOptional({ default: 20 })
	@IsOptional()
	@Type(() => Number)
	@IsInt()
	@Min(1)
	@Max(100)
	limit = 20;
}

export class SignalsQuery extends PageQuery {
	@ApiPropertyOptional({ enum: SignalStatus })
	@IsOptional()
	@IsEnum(SignalStatus)
	status?: SignalStatus;

	@ApiPropertyOptional()
	@IsOptional()
	@Type(() => Number)
	@IsInt()
	channelId?: number;
}

export class PositionsQuery extends PageQuery {
	@ApiPropertyOptional({ enum: PositionStatus })
	@IsOptional()
	@IsEnum(PositionStatus)
	status?: PositionStatus;
}
