import { Transform } from 'class-transformer';
import {
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

export class StartUploadDto {
  /**
   * Name of the file, with its extension.
   * @example "viagem praia.mp4"
   */
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  file_name: string;

  /**
   * Size of the file in bytes, up to 10737418240 (10 GiB).
   * @example 671088640
   */
  @IsInt()
  @Min(1)
  file_size: number;

  /**
   * `video/mp4` or `video/webm`.
   * @example "video/mp4"
   */
  @IsString()
  mime_type: string;

  /**
   * Title of the video. Without it, the file name without the extension is used.
   * @example "Viagem para a praia"
   */
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  title?: string;
}
