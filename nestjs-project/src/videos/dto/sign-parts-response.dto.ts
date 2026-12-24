import { ApiProperty } from '@nestjs/swagger';

export class SignedPartDto {
  @ApiProperty({ type: 'integer', example: 1 })
  part_number: number;

  @ApiProperty({
    description:
      'Send the bytes of the part here with PUT, without a token. The storage answers 403 if the size is not exactly the one of the part, or if the URL has expired',
  })
  url: string;
}

export class SignPartsResponseDto {
  @ApiProperty({ type: [SignedPartDto] })
  parts: SignedPartDto[];

  @ApiProperty({
    format: 'date-time',
    description: 'After this, ask for new URLs',
  })
  expires_at: string;
}
