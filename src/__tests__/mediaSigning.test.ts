declare const jest: any;

process.env.S3_BUCKET_NAME = 'my-bucket';
process.env.AWS_REGION = 'ap-south-1';

const mockSign = jest.fn(async (_c: any, cmd: any) => `https://signed.example/${cmd.input.Key}`);
jest.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: (...a: any[]) => mockSign(...a) }));
jest.mock('../shared/database', () => ({ query: jest.fn(), pool: {} }));

import { s3Service } from '../modules/s3/s3.service';
import { transformDriverUrls, mapDriverListRow } from '../modules/driver-management/driverManagement.repository';

const S3 = 'https://my-bucket.s3.ap-south-1.amazonaws.com/drivers/1/selfie.jpg';
const SIGNED = 'https://signed.example/drivers/1/selfie.jpg';

beforeEach(() => mockSign.mockClear());

describe('s3Service.signedMediaUrl', () => {
  it('signs an S3 URL in our bucket', async () => {
    expect(await s3Service.signedMediaUrl(S3)).toBe(SIGNED);
  });

  it('unwraps and signs a proxy URL on any host, even an internal one', async () => {
    for (const host of ['http://127.0.0.1:1234', 'https://user-api.example.com', '']) {
      expect(await s3Service.signedMediaUrl(`${host}/api/media/proxy?url=${encodeURIComponent(S3)}`)).toBe(SIGNED);
    }
  });

  it('leaves other buckets, other hosts and empty values alone', async () => {
    const other = 'https://other-bucket.s3.ap-south-1.amazonaws.com/x.jpg';
    expect(await s3Service.signedMediaUrl(other)).toBe(other);
    expect(await s3Service.signedMediaUrl('https://cdn.example.com/a.png')).toBe('https://cdn.example.com/a.png');
    expect(await s3Service.signedMediaUrl('')).toBe('');
    expect(mockSign).not.toHaveBeenCalled();
  });

  it('rounds the signing time so a link is stable (cacheable) within a window', async () => {
    await s3Service.signedMediaUrl(S3);
    const { expiresIn, signingDate } = mockSign.mock.calls[0][2];
    expect(expiresIn).toBe(7200);
    expect(signingDate.getTime() % (30 * 60 * 1000)).toBe(0);
    expect(Date.now() - signingDate.getTime()).toBeLessThan(30 * 60 * 1000);
  });

  it('falls back to the stored value when signing fails', async () => {
    mockSign.mockRejectedValueOnce(new Error('no creds'));
    expect(await s3Service.signedMediaUrl(S3)).toBe(S3);
  });
});

describe('transformDriverUrls', () => {
  it('signs the profile photo (JSON or plain) and every document side', async () => {
    const d = await transformDriverUrls({
      profile_pic_url: JSON.stringify({ url: S3 }),
      documents: [
        { document_type: 'license', document_url: { front: S3, back: S3 } },
        { document_type: 'rc', document_url: S3 },
      ],
    });
    expect(d.profile_pic_url).toBe(SIGNED);
    expect(d.profilePicUrl).toBe(SIGNED);
    expect(d.profile_picture).toBe(SIGNED);
    expect(d.documents[0].document_url).toEqual({ front: SIGNED, back: SIGNED });
    expect(d.documents[1].document_url).toBe(SIGNED);
  });

  it('falls back to the profile selfie document', async () => {
    const d = await transformDriverUrls({ documents: [{ document_type: 'PROFILE_SELFIE', document_url: { url: S3 } }] });
    expect(d.profile_pic_url).toBe(SIGNED);
  });

  it('list rows are signed too', async () => {
    const row = await mapDriverListRow({ profile_pic_url: S3, documents: [] });
    expect(row.profile_pic_url).toBe(SIGNED);
  });
});
