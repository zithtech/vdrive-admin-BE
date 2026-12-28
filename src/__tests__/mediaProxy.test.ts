declare const jest: any;

process.env.S3_BUCKET_NAME = 'my-bucket';
process.env.AWS_REGION = 'ap-south-1';

jest.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: jest.fn(async () => 'https://signed.example/obj'),
}));

import { s3Service } from '../modules/s3/s3.service';
import { S3Controller } from '../modules/s3/s3.controller';

const res = () => {
  const r: any = {};
  r.status = jest.fn(() => r);
  r.send = jest.fn(() => r);
  r.setHeader = jest.fn();
  r.redirect = jest.fn();
  return r;
};

describe('Media proxy', () => {
  it('reads the key from virtual-hosted and path-style URLs of our bucket', () => {
    expect(s3Service.keyFromUrl('https://my-bucket.s3.ap-south-1.amazonaws.com/drivers/a%20b.jpg?x=1')).toBe('drivers/a b.jpg');
    expect(s3Service.keyFromUrl('https://s3.ap-south-1.amazonaws.com/my-bucket/drivers/p.png')).toBe('drivers/p.png');
  });

  it('refuses other buckets, other hosts and junk', () => {
    expect(s3Service.keyFromUrl('https://other-bucket.s3.ap-south-1.amazonaws.com/x.jpg')).toBeNull();
    expect(s3Service.keyFromUrl('https://my-bucket.evil.com/x.jpg')).toBeNull();
    expect(s3Service.keyFromUrl('not a url')).toBeNull();
    expect(s3Service.keyFromUrl('https://my-bucket.s3.ap-south-1.amazonaws.com/')).toBeNull();
  });

  it('redirects to a signed URL', async () => {
    const r = res();
    await S3Controller.proxyMedia({ query: { url: 'https://my-bucket.s3.ap-south-1.amazonaws.com/d/1.jpg' } } as any, r);
    expect(r.redirect).toHaveBeenCalledWith(302, 'https://signed.example/obj');
    expect(r.setHeader).toHaveBeenCalledWith('Cross-Origin-Resource-Policy', 'cross-origin');
  });

  it('answers 400 without a usable url', async () => {
    for (const query of [{}, { url: 'https://example.com/a.jpg' }]) {
      const r = res();
      await S3Controller.proxyMedia({ query } as any, r);
      expect(r.status).toHaveBeenCalledWith(400);
    }
  });
});
