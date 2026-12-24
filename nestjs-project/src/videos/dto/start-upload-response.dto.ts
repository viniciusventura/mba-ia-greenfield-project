import { ApiProperty } from '@nestjs/swagger';
import { VideoStatus } from '../entities/video.entity';

export class StartUploadResponseDto {
  @ApiProperty({
    description: 'Identifies the video in its unique URL',
    example: 'PyuMHnpNTpucVQ0fanuMnQ',
  })
  public_name: string;

  @ApiProperty({ example: 'viagem praia' })
  title: string;

  @ApiProperty({ enum: VideoStatus, example: VideoStatus.DRAFT })
  status: VideoStatus;

  @ApiProperty({
    type: 'integer',
    description: 'Size of each part in bytes; the last one may be smaller',
    example: 67108864,
  })
  part_size: number;

  @ApiProperty({
    type: 'integer',
    description: 'How many parts to send',
    example: 10,
  })
  part_count: number;
}
