import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsString,
  MaxLength,
  Min,
} from 'class-validator';
import { ALLOWED_VIDEO_CONTENT_TYPES } from '../videos.constants';

export class CreateVideoDto {
  /** Video title shown to viewers. */
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  title: string;

  /** Original file name (used for downloads). */
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  filename: string;

  /** MIME type of the file. */
  @IsIn(ALLOWED_VIDEO_CONTENT_TYPES)
  content_type: string;

  /** File size in bytes (max VIDEO_MAX_SIZE_BYTES, 10 GiB by default). */
  @IsInt()
  @Min(1)
  size_bytes: number;
}
