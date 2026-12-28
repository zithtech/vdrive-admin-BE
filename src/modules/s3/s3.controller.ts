import { Request, Response, NextFunction } from 'express';
import { logger } from '../../shared/logger';
import { successResponse } from '../../shared/errorHandler';
import { s3Service } from './s3.service';

export const S3Controller = {
  async generateUploadUrl(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { key, contentType } = req.body;
      if (!key || !contentType) {
        res.status(400).json({ success: false, message: 'Key and ContentType are required' });
        return;
      }
      const result = await s3Service.getUploadUrl(key, contentType);
      successResponse(res, 200, 'Presigned URL generated successfully', result);
    } catch (error: any) {
      next(error);
    }
  },

  /**
   * GET /api/media/proxy?url=<s3 url>
   * Redirects to a signed read URL so <img> tags can show private bucket objects.
   * Only objects in our own bucket are signed.
   */
  async proxyMedia(req: Request, res: Response): Promise<void> {
    const url = req.query.url;
    if (!url || typeof url !== 'string') {
      res.status(400).send('url is required');
      return;
    }
    const key = s3Service.keyFromUrl(url);
    if (!key) {
      res.status(400).send('Only URLs in the app bucket can be proxied');
      return;
    }
    try {
      const signedUrl = await s3Service.getReadUrl(key);
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.setHeader('Cache-Control', 'private, max-age=300');
      res.redirect(302, signedUrl);
    } catch (error) {
      logger.error('Media proxy error:', error);
      res.status(500).send('Error proxying media');
    }
  },
};
