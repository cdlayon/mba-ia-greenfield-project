import { ApiProperty } from '@nestjs/swagger';
import { VideoResponseDto } from './video-response.dto';

export class PresignedPartDto {
  @ApiProperty({ example: 1 })
  part_number: number;

  @ApiProperty({
    description: 'Presigned PUT URL on the object storage host (not the API)',
  })
  url: string;
}

export class UploadSessionDto {
  @ApiProperty()
  upload_id: string;

  @ApiProperty({ example: 104857600 })
  part_size_bytes: number;

  @ApiProperty({ example: 103 })
  part_count: number;

  @ApiProperty({ description: 'When the part URLs expire' })
  expires_at: Date;

  @ApiProperty({ type: [PresignedPartDto] })
  parts: PresignedPartDto[];
}

export class InitiateUploadResponseDto {
  @ApiProperty({ type: VideoResponseDto })
  video: VideoResponseDto;

  @ApiProperty({ type: UploadSessionDto })
  upload: UploadSessionDto;
}
