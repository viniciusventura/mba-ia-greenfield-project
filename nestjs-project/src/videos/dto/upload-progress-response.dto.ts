import { ApiProperty } from '@nestjs/swagger';

export class UploadProgressResponseDto {
  @ApiProperty({
    type: 'integer',
    description: 'Size of each part in bytes; the last one may be smaller',
    example: 67108864,
  })
  part_size: number;

  @ApiProperty({ type: 'integer', example: 10 })
  part_count: number;

  @ApiProperty({
    type: 'integer',
    isArray: true,
    description: 'Numbers of the parts already received',
    example: [1, 2, 3],
  })
  uploaded_parts: number[];
}
