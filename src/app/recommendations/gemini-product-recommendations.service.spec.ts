import { ConfigService } from '@nestjs/config';
import { GeminiProductRecommendationsService } from './gemini-product-recommendations.service';

const basket = [{ id: 'basket-item', name: 'Coffee', category: 'Drink' }];
const candidates = [
  { id: 'candidate-one', name: 'Cake', category: 'Food' },
  { id: 'candidate-two', name: 'Cookie', category: 'Food' },
];

describe('GeminiProductRecommendationsService', () => {
  let service: GeminiProductRecommendationsService;
  let fetchSpy: jest.SpyInstance;

  beforeEach(() => {
    service = new GeminiProductRecommendationsService(
      new ConfigService({
        AI_PRODUCT_RECOMMENDATIONS_ENABLED: true,
        GEMINI_API_KEY: 'fixture-secret-never-in-url',
        GEMINI_MODEL: 'gemini-3.5-flash-lite',
        GEMINI_TIMEOUT_MS: 1_000,
      }),
    );
  });

  afterEach(() => {
    service.onModuleDestroy();
    jest.restoreAllMocks();
  });

  it('accepts only a candidate ID and keeps the key out of the URL', async () => {
    fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [{ text: '{"recommendationIds":["candidate-two"]}' }],
              },
            },
          ],
        }),
      ),
    );

    await expect(service.choose(basket, candidates)).resolves.toEqual([
      'candidate-two',
    ]);
    const [url, options] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).not.toContain('fixture-secret');
    expect(options.headers).toMatchObject({
      'x-goog-api-key': 'fixture-secret-never-in-url',
    });
    if (typeof options.body !== 'string') {
      throw new Error('Expected Gemini request body to be JSON text.');
    }
    expect(JSON.parse(options.body).contents[0].parts[0].text).toContain(
      'candidate-one',
    );
  });

  it.each([
    ['an ID outside the candidate set', '{"recommendationIds":["invented"]}'],
    [
      'duplicate IDs',
      '{"recommendationIds":["candidate-one","candidate-one"]}',
    ],
  ])('falls back for %s', async (_label, output) => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          candidates: [
            {
              finishReason: 'STOP',
              content: { parts: [{ text: output }] },
            },
          ],
        }),
      ),
    );

    await expect(service.choose(basket, candidates)).resolves.toBeNull();
  });

  it('falls back when the provider rejects the request', async () => {
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 503 }));

    await expect(service.choose(basket, candidates)).resolves.toBeNull();
  });
});
