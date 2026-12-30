import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { test } from 'node:test';
import type { ConnectionOptions } from 'node:tls';
import { createLodgeClient } from './database-tls';

for (const params of ['', '?ssl=false&sslmode=disable&sslrootcert=system&SSLKey=x&application_name=lodge']) {
  test(`Lodge client requires authenticated TLS ${params ? 'despite URL overrides' : 'by default'}`, async () => {
    const client = createLodgeClient(`postgresql://test:pass@pooler.example.com:5432/postgres${params}`);
    try {
      const { ssl, connection } = client.options;
      assert.ok(ssl && typeof ssl === 'object');
      const tls = ssl as ConnectionOptions;
      assert.equal(tls.rejectUnauthorized, true);
      assert.equal(tls.minVersion, 'TLSv1.3');
      assert.equal(tls.ciphers?.split(':')[0], 'TLS_AES_256_GCM_SHA384');
      assert.equal(new X509Certificate(tls.ca as string).fingerprint256,
        '80:70:25:AD:50:D4:ED:21:9D:2C:9C:7D:29:9C:00:4F:82:4E:B0:0C:F7:F6:5A:FE:F6:07:D0:7B:72:E6:CA:FA');
      assert.ok(!Object.keys(connection).some(key => /^ssl/i.test(key)));
      if (params) assert.equal(connection.application_name, 'lodge');
    } finally {
      await client.end();
    }
  });
}
