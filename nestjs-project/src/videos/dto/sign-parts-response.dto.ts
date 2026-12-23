import { ApiProperty } from '@nestjs/swagger';

export class SignedPartDto {
  @ApiProperty({ example: 1 })
  part_number: number;

  @ApiProperty({
    description: 'Send the bytes of the part here with PUT, without a token',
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
