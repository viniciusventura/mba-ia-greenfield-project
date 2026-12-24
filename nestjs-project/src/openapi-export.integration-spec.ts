import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportSpec } from './openapi-export';

describe('exportSpec (integration)', () => {
  let outputPath: string;
  let document: Record<string, unknown>;

  beforeAll(async () => {
    outputPath = join(tmpdir(), `openapi-test-${Date.now()}.json`);
    await exportSpec(outputPath);
    document = JSON.parse(readFileSync(outputPath, 'utf-8')) as Record<
      string,
      unknown
    >;
  }, 30_000);

  it('exports a valid OpenAPI 3.x document', () => {
    expect(document.openapi).toMatch(/^3\./);
  });

  it('sets info.title to "StreamTube API"', () => {
    const info = document.info as Record<string, unknown>;
    expect(info.title).toBe('StreamTube API');
  });

  it('sets info.version to "1.0"', () => {
    const info = document.info as Record<string, unknown>;
    expect(info.version).toBe('1.0');
  });

  it('includes access-token Bearer security scheme', () => {
    const components = document.components as Record<string, unknown>;
    const schemes = components.securitySchemes as Record<
      string,
      Record<string, unknown>
    >;
    expect(schemes['access-token']).toMatchObject({
      type: 'http',
      scheme: 'bearer',
      bearerFormat: 'JWT',
    });
  });

  it('includes non-empty components.schemas from DTO inference', () => {
    const components = document.components as Record<string, unknown>;
    const schemas = components.schemas as Record<string, unknown>;
    expect(Object.keys(schemas).length).toBeGreaterThan(0);
  });

  it('includes ApiErrorEnvelope schema with expected properties', () => {
    const components = document.components as Record<string, unknown>;
    const schemas = components.schemas as Record<
      string,
      Record<string, unknown>
    >;
    expect(schemas['ApiErrorEnvelope']).toBeDefined();
    const props = schemas['ApiErrorEnvelope'].properties as Record<
      string,
      unknown
    >;
    expect(props).toHaveProperty('statusCode');
    expect(props).toHaveProperty('error');
    expect(props).toHaveProperty('message');
    expect(props).toHaveProperty('code');
  });

  it('has at least one path with a 401 response referencing ApiErrorEnvelope', () => {
    const paths = document.paths as Record<
      string,
      Record<string, Record<string, unknown>>
    >;
    const apiErrorRef = '#/components/schemas/ApiErrorEnvelope';

    const hasRef = Object.values(paths).some((methods) =>
      Object.values(methods).some((operation) => {
        const responses = operation.responses as Record<
          string,
          Record<string, unknown>
        >;
        const r401 = responses?.['401'];
        if (!r401) return false;
        const content = r401.content as Record<string, Record<string, unknown>>;
        const jsonContent = content?.['application/json'];
        const schema = jsonContent?.schema as Record<string, unknown>;
        return schema?.['$ref'] === apiErrorRef;
      }),
    );

    expect(hasRef).toBe(true);
  });

  it('protected auth endpoints include access-token security requirement', () => {
    const paths = document.paths as Record<
      string,
      Record<string, Record<string, unknown>>
    >;
    const protectedPaths = [
      { path: '/auth/logout', method: 'post' },
      { path: '/auth/me', method: 'get' },
    ];

    for (const { path, method } of protectedPaths) {
      const operation = paths[path]?.[method];
      expect(operation).toBeDefined();
      const security = operation?.security as Array<Record<string, unknown>>;
      expect(security).toBeDefined();
      expect(security.some((req) => 'access-token' in req)).toBe(true);
    }
  });

  // Keyed by route, with the documented status codes.
  const responsesOf = (spec: Record<string, unknown>) => {
    const paths = spec.paths as Record<
      string,
      Record<string, { responses: object }>
    >;
    return Object.fromEntries(
      Object.entries(paths).flatMap(([path, methods]) =>
        Object.entries(methods).map(([method, { responses }]) => [
          `${method.toUpperCase()} ${path}`,
          Object.keys(responses).sort(),
        ]),
      ),
    );
  };

  it('documents the 9 video endpoints with their responses', () => {
    const videos = Object.entries(responsesOf(document)).filter(([route]) =>
      route.includes('/videos'),
    );

    expect(Object.fromEntries(videos)).toEqual({
      'POST /videos': ['201', '400', '401', '409', '413', '415', '429', '503'],
      'GET /videos/{publicName}': ['200', '401', '404', '429'],
      'GET /videos/{publicName}/stream-url': [
        '200',
        '401',
        '404',
        '409',
        '429',
      ],
      'GET /videos/{publicName}/download-url': [
        '200',
        '401',
        '404',
        '409',
        '429',
      ],
      'POST /videos/{publicName}/retry': [
        '202',
        '401',
        '404',
        '409',
        '429',
        '503',
      ],
      'POST /videos/{publicName}/upload/part-urls': [
        ...['200', '400', '401', '404', '409', '429'],
      ],
      'GET /videos/{publicName}/upload': [
        ...['200', '401', '404', '409', '410', '429', '503'],
      ],
      'DELETE /videos/{publicName}/upload': [
        ...['204', '401', '404', '409', '429', '503'],
      ],
      'POST /videos/{publicName}/upload/complete': [
        ...['202', '401', '404', '409', '410', '429', '503'],
      ],
    });
  });

  // `npm run openapi:export` updates the committed file.
  it('has the same endpoints as the committed openapi.json, which has the request fields', () => {
    const committed = JSON.parse(
      readFileSync('openapi.json', 'utf-8'),
    ) as typeof document;

    expect(responsesOf(committed)).toEqual(responsesOf(document));
    const { schemas } = committed.components as {
      schemas: Record<string, { properties: object }>;
    };
    expect(Object.keys(schemas.StartUploadDto.properties).sort()).toEqual([
      'file_name',
      'file_size',
      'mime_type',
      'title',
    ]);
    expect(Object.keys(schemas.LoginDto.properties)).toEqual([
      'email',
      'password',
    ]);
  });

  // The tests do not run the Swagger plugin, so they only see what the DTOs
  // declare with `@ApiProperty`, as every response field does.
  it('has the declared fields of every DTO in the committed openapi.json', () => {
    const committed = JSON.parse(
      readFileSync('openapi.json', 'utf-8'),
    ) as typeof document;
    const fieldsOf = (spec: typeof document) =>
      (
        spec.components as {
          schemas: Record<string, { properties?: Record<string, object> }>;
        }
      ).schemas;
    const current = fieldsOf(document);
    const saved = fieldsOf(committed);

    expect(Object.keys(saved).sort()).toEqual(Object.keys(current).sort());
    for (const [name, { properties = {} }] of Object.entries(current)) {
      const savedFields = saved[name].properties ?? {};
      expect({ name, fields: savedFields }).toMatchObject({
        name,
        fields: properties,
      });
      if (name.startsWith('Video') || name.endsWith('ResponseDto')) {
        expect(Object.keys(savedFields).sort()).toEqual(
          Object.keys(properties).sort(),
        );
      }
    }
  });

  it('all auth endpoints have a non-empty summary', () => {
    const paths = document.paths as Record<
      string,
      Record<string, Record<string, unknown>>
    >;
    const authPaths = Object.entries(paths).filter(([p]) =>
      p.startsWith('/auth/'),
    );

    expect(authPaths.length).toBeGreaterThan(0);

    for (const [, methods] of authPaths) {
      for (const operation of Object.values(methods)) {
        expect(typeof operation.summary).toBe('string');
        expect((operation.summary as string).length).toBeGreaterThan(0);
      }
    }
  });
});
