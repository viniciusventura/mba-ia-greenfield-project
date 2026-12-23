import { ApiProperty } from '@nestjs/swagger';
import { VideoStatus } from '../entities/video.entity';

export class VideoProcessingResponseDto {
  @ApiProperty({ example: 'PyuMHnpNTpucVQ0fanuMnQ' })
  public_name: string;

  @ApiProperty({ enum: VideoStatus, example: VideoStatus.PROCESSING })
  status: VideoStatus;
}
