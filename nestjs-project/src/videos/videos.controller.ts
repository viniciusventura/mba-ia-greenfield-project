import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { JwtPayload } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { ApiErrorEnvelope } from '../common/openapi/api-error-envelope.dto';
import videosConfig from '../config/videos.config';
import { VideoProcessingResponseDto } from './dto/video-processing-response.dto';
import { PlaybackUrlResponseDto } from './dto/playback-url-response.dto';
import { SignPartsResponseDto } from './dto/sign-parts-response.dto';
import { SignPartsDto } from './dto/sign-parts.dto';
import { StartUploadResponseDto } from './dto/start-upload-response.dto';
import { StartUploadDto } from './dto/start-upload.dto';
import { UploadProgressResponseDto } from './dto/upload-progress-response.dto';
import { VideoResponseDto } from './dto/video-response.dto';
import { VideosService } from './videos.service';

@ApiTags('videos')
@ApiBearerAuth('access-token')
// The default limit protects the login; checking the status of a video needs more.
@Throttle({ default: { limit: () => videosConfig().requestsPerMinute } })
@ApiResponse({
  status: 429,
  description: 'Too many calls in the last minute (60 per route by default)',
  schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
})
@Controller('videos')
export class VideosController {
  constructor(private readonly videosService: VideosService) {}

  @Post()
  @ApiOperation({
    summary: 'Start a video upload',
    description:
      'Creates the video as a draft and opens a multipart upload. The file is then sent in parts, directly to the storage.',
  })
  @ApiResponse({
    status: 201,
    description: 'Upload started',
    type: StartUploadResponseDto,
  })
  @ApiResponse({
    status: 400,
    description: 'Validation failed',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description:
      'The user reached the limit of uploads in progress (3 by default)',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 413,
    description: 'The file is larger than the maximum (10 GiB by default)',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 415,
    description: 'The file is neither MP4 nor WebM',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 503,
    description: 'The storage is temporarily unavailable',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async startUpload(
    @CurrentUser() user: JwtPayload,
    @Body() dto: StartUploadDto,
  ): Promise<StartUploadResponseDto> {
    return this.videosService.startUpload(user.sub, dto);
  }

  @Get(':publicName')
  @ApiOperation({
    summary: 'Get a video',
    description:
      'Returns the data and the status of the video. Call it from time to time to follow the processing.',
  })
  @ApiResponse({
    status: 200,
    description: 'The video',
    type: VideoResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'The video does not exist or belongs to someone else',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async getVideo(
    @CurrentUser() user: JwtPayload,
    @Param('publicName') publicName: string,
  ): Promise<VideoResponseDto> {
    return this.videosService.getVideo(user.sub, publicName);
  }

  @Get(':publicName/stream-url')
  @ApiOperation({
    summary: 'Get the URL to watch the video',
    description:
      'Give the URL to the player. The storage delivers only the stretches it asks for.',
  })
  @ApiResponse({
    status: 200,
    description: 'Signed URL',
    type: PlaybackUrlResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'The video does not exist or belongs to someone else',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'The video is not ready',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async getStreamUrl(
    @CurrentUser() user: JwtPayload,
    @Param('publicName') publicName: string,
  ): Promise<PlaybackUrlResponseDto> {
    return this.videosService.getStreamUrl(user.sub, publicName);
  }

  @Get(':publicName/download-url')
  @ApiOperation({
    summary: 'Get the URL to download the video',
    description:
      'The browser saves the original file, under its original name.',
  })
  @ApiResponse({
    status: 200,
    description: 'Signed URL',
    type: PlaybackUrlResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'The video does not exist or belongs to someone else',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'The video is not ready',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async getDownloadUrl(
    @CurrentUser() user: JwtPayload,
    @Param('publicName') publicName: string,
  ): Promise<PlaybackUrlResponseDto> {
    return this.videosService.getDownloadUrl(user.sub, publicName);
  }

  @Post(':publicName/upload/part-urls')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Get the URLs to send the parts',
    description:
      'Signs one URL per requested part. Call it again to renew expired URLs.',
  })
  @ApiResponse({
    status: 200,
    description: 'Signed URLs',
    type: SignPartsResponseDto,
  })
  @ApiResponse({
    status: 400,
    description: 'Validation failed, or a part number is out of range',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'The video does not exist or belongs to someone else',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'The upload has already been completed',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async signParts(
    @CurrentUser() user: JwtPayload,
    @Param('publicName') publicName: string,
    @Body() dto: SignPartsDto,
  ): Promise<SignPartsResponseDto> {
    return this.videosService.signParts(user.sub, publicName, dto.part_numbers);
  }

  @Get(':publicName/upload')
  @ApiOperation({
    summary: 'Get the upload progress',
    description:
      'Lists the parts already received, so an interrupted upload can send only the others.',
  })
  @ApiResponse({
    status: 200,
    description: 'Parts already received',
    type: UploadProgressResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'The video does not exist or belongs to someone else',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'The upload has already been completed',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 410,
    description: 'The upload has expired',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 503,
    description: 'The storage is temporarily unavailable',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async getUploadProgress(
    @CurrentUser() user: JwtPayload,
    @Param('publicName') publicName: string,
  ): Promise<UploadProgressResponseDto> {
    return this.videosService.getUploadProgress(user.sub, publicName);
  }

  @Post(':publicName/upload/complete')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Complete the upload',
    description:
      'Checks the parts, joins the file and starts the processing. Safe to repeat: the file is not sent again and the video is processed once.',
  })
  @ApiResponse({
    status: 202,
    description: 'File received, processing requested',
    type: VideoProcessingResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'The video does not exist or belongs to someone else',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description:
      'Parts are missing, the file differs from the one declared, or the upload has already been completed',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 410,
    description: 'The upload has expired',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 503,
    description:
      'The storage or the processing is temporarily unavailable; repeat the call later, without sending the file again',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async completeUpload(
    @CurrentUser() user: JwtPayload,
    @Param('publicName') publicName: string,
  ): Promise<VideoProcessingResponseDto> {
    return this.videosService.completeUpload(user.sub, publicName);
  }

  @Post(':publicName/retry')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Process a failed video again',
    description:
      'Only for videos whose failure has can_retry true. The file is not sent again.',
  })
  @ApiResponse({
    status: 202,
    description: 'Processing requested',
    type: VideoProcessingResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'The video does not exist or belongs to someone else',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'The video has not failed, or the problem is in the file',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 503,
    description:
      'The processing is temporarily unavailable; the video stays as failed',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async retryProcessing(
    @CurrentUser() user: JwtPayload,
    @Param('publicName') publicName: string,
  ): Promise<VideoProcessingResponseDto> {
    return this.videosService.retryProcessing(user.sub, publicName);
  }

  @Delete(':publicName/upload')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Cancel the upload',
    description: 'Discards the parts already sent and removes the draft.',
  })
  @ApiResponse({ status: 204, description: 'Upload cancelled' })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'The video does not exist or belongs to someone else',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'The upload has already been completed',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 503,
    description: 'The storage is temporarily unavailable',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async cancelUpload(
    @CurrentUser() user: JwtPayload,
    @Param('publicName') publicName: string,
  ): Promise<void> {
    return this.videosService.cancelUpload(user.sub, publicName);
  }
}
