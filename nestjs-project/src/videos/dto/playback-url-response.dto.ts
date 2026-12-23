import { ApiProperty } from '@nestjs/swagger';

export class PlaybackUrlResponseDto {
  @ApiProperty({
    description:
      'Temporary URL of the storage, used without a token. It accepts the Range header and answers 206 with only the requested stretch',
  })
  url: string;

  @ApiProperty({
    format: 'date-time',
    description: 'After this, ask for a new URL',
  })
  expires_at: string;
}
