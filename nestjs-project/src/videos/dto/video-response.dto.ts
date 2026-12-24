import { ApiProperty } from '@nestjs/swagger';
import { VideoStatus } from '../entities/video.entity';

export class VideoMetadataDto {
  @ApiProperty({ example: 'mp4' })
  container: string;

  @ApiProperty({ example: 'h264' })
  video_codec: string;

  @ApiProperty({
    type: String,
    required: false,
    nullable: true,
    description: 'Null when the video has no sound',
    example: 'aac',
  })
  audio_codec: string | null;

  @ApiProperty({
    type: Number,
    required: false,
    nullable: true,
    description: 'Frames per second',
    example: 29.97,
  })
  frame_rate: number | null;

  @ApiProperty({
    type: 'integer',
    required: false,
    nullable: true,
    description: 'Bits per second',
    example: 800000,
  })
  bit_rate: number | null;
}

export class VideoFailureDto {
  @ApiProperty({ example: 'The file is corrupted or has no video' })
  reason: string;

  @ApiProperty({
    description: 'False when the problem is in the file itself',
    example: false,
  })
  can_retry: boolean;
}

export class VideoResponseDto {
  @ApiProperty({
    description: 'Identifies the video in its unique URL',
    example: 'PyuMHnpNTpucVQ0fanuMnQ',
  })
  public_name: string;

  @ApiProperty({ example: 'viagem praia' })
  title: string;

  @ApiProperty({ enum: VideoStatus, example: VideoStatus.READY })
  status: VideoStatus;

  @ApiProperty({ example: 'video/mp4' })
  mime_type: string;

  @ApiProperty({ type: 'integer', example: 671088640 })
  size_bytes: number;

  @ApiProperty({
    type: Number,
    required: false,
    nullable: true,
    description: 'Null until the video is processed',
    example: 200.5,
  })
  duration_seconds: number | null;

  @ApiProperty({
    type: 'integer',
    required: false,
    nullable: true,
    description: 'Null until the video is processed',
    example: 1920,
  })
  width: number | null;

  @ApiProperty({
    type: 'integer',
    required: false,
    nullable: true,
    description: 'Null until the video is processed',
    example: 1080,
  })
  height: number | null;

  @ApiProperty({
    type: VideoMetadataDto,
    required: false,
    nullable: true,
    description: 'Null until the video is processed',
  })
  metadata: VideoMetadataDto | null;

  @ApiProperty({
    type: String,
    required: false,
    nullable: true,
    description: 'Temporary URL of the thumbnail; only when the video is ready',
  })
  thumbnail_url: string | null;

  @ApiProperty({
    type: VideoFailureDto,
    required: false,
    nullable: true,
    description: 'Only when the processing has failed',
  })
  failure: VideoFailureDto | null;

  @ApiProperty({ format: 'date-time' })
  created_at: string;
}
