import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Res,
  StreamableFile,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiOperation,
  ApiProduces,
  ApiResponse,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type { Response } from 'express';
import type { JwtPayload } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Public } from '../auth/decorators/public.decorator';
import { ApiErrorEnvelope } from '../common/openapi/api-error-envelope.dto';
import { CompleteUploadDto } from './dto/complete-upload.dto';
import { CreateVideoDto } from './dto/create-video.dto';
import { InitiateUploadResponseDto } from './dto/initiate-upload-response.dto';
import { VideoResponseDto } from './dto/video-response.dto';
import { VideosService } from './videos.service';

@ApiTags('videos')
@Controller('videos')
export class VideosController {
  constructor(private readonly videosService: VideosService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Start a video upload',
    description:
      'Pre-registers the video as a draft with a unique URL slug and returns presigned multipart URLs. The client uploads the parts directly to object storage (up to 10 GiB) and then calls the upload-completion endpoint.',
  })
  @ApiResponse({
    status: 201,
    description: 'Draft created and upload session opened',
    type: InitiateUploadResponseDto,
  })
  @ApiResponse({
    status: 400,
    description: 'Validation failed (e.g. unsupported content type)',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'The authenticated user has no channel',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 413,
    description: 'Declared size exceeds the maximum (10 GiB)',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async create(
    @CurrentUser() user: JwtPayload,
    @Body() dto: CreateVideoDto,
  ): Promise<InitiateUploadResponseDto> {
    return this.videosService.initiateUpload(user.sub, dto);
  }

  @Post(':id/upload-completion')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Complete a video upload',
    description:
      'Completes the multipart upload with the part ETags, moves the video to "processing" and enqueues the processing job (duration, metadata and thumbnail are extracted asynchronously by the video worker).',
  })
  @ApiResponse({
    status: 202,
    description: 'Upload completed; processing scheduled',
    type: VideoResponseDto,
  })
  @ApiResponse({
    status: 400,
    description: 'Validation failed or parts rejected by storage',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 403,
    description: 'Video does not belong to the caller',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Video is not a draft (already completed)',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 413,
    description: 'Uploaded file exceeds the maximum size',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async completeUpload(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CompleteUploadDto,
  ): Promise<VideoResponseDto> {
    return this.videosService.completeUpload(user.sub, id, dto);
  }

  // Read endpoints: anonymous viewing (CLAUDE.md) and not rate-limited, because
  // every seek is a new Range request (phase-03-videos/TD-07 revisions).

  @Public()
  @SkipThrottle()
  @Get(':slug')
  @ApiOperation({
    summary: 'Get a video by its unique URL id',
    description:
      'Returns the video, its processing status and the stream, download and thumbnail URLs.',
  })
  @ApiResponse({
    status: 200,
    description: 'Video found',
    type: VideoResponseDto,
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async findOne(@Param('slug') slug: string): Promise<VideoResponseDto> {
    return this.videosService.findBySlug(slug);
  }

  @Public()
  @SkipThrottle()
  @Get(':slug/stream')
  @ApiOperation({
    summary: 'Stream a video',
    description:
      'Streams the video with HTTP Range support: a single byte range returns 206 Partial Content, so players start and seek without downloading the whole file.',
  })
  @ApiHeader({
    name: 'Range',
    required: false,
    description: 'Byte range, e.g. bytes=0-1048575',
  })
  @ApiProduces('video/*')
  @ApiResponse({ status: 200, description: 'Full video content' })
  @ApiResponse({ status: 206, description: 'Requested byte range' })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Video is not ready yet',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 416,
    description: 'Range not satisfiable',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async stream(
    @Param('slug') slug: string,
    @Headers('range') range: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const content = await this.videosService.openStream(slug, range);
    res.setHeader('Accept-Ranges', 'bytes');
    if (content.contentRange) {
      res.status(HttpStatus.PARTIAL_CONTENT);
      res.setHeader('Content-Range', content.contentRange);
    }
    return new StreamableFile(content.stream, {
      type: content.contentType,
      length: content.contentLength,
    });
  }

  @Public()
  @SkipThrottle()
  @Get(':slug/download')
  @ApiOperation({
    summary: 'Download a video',
    description: 'Returns the original file as an attachment.',
  })
  @ApiProduces('video/*')
  @ApiResponse({ status: 200, description: 'Original video file' })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Video is not ready yet',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async download(@Param('slug') slug: string): Promise<StreamableFile> {
    const content = await this.videosService.openDownload(slug);
    return new StreamableFile(content.stream, {
      type: content.contentType,
      length: content.contentLength,
      disposition: `attachment; filename="${encodeURIComponent(content.filename)}"`,
    });
  }

  @Public()
  @SkipThrottle()
  @Get(':slug/thumbnail')
  @ApiOperation({
    summary: 'Get the video thumbnail',
    description:
      'JPEG generated by the video worker from a frame of the video.',
  })
  @ApiProduces('image/jpeg')
  @ApiResponse({ status: 200, description: 'Thumbnail image' })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Video is not ready yet',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async thumbnail(@Param('slug') slug: string): Promise<StreamableFile> {
    const content = await this.videosService.openThumbnail(slug);
    return new StreamableFile(content.stream, {
      type: content.contentType,
      length: content.contentLength,
    });
  }
}
