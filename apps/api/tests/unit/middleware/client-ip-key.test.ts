import { describe, expect, it } from 'vitest';
import type { Request } from 'express';
import { clientIpKey } from '../../../src/middleware/rate-limit';

const key = (ip: string | undefined) => clientIpKey({ ip } as Request);

describe('clientIpKey', () => {
  it('leaves IPv4 unchanged', () => {
    expect(key('198.51.100.1')).toBe('198.51.100.1');
  });

  it('reduces an IPv4-mapped IPv6 address to the IPv4 address, in either notation', () => {
    expect(key('::ffff:198.51.100.1')).toBe('198.51.100.1');
    expect(key('::ffff:c633:6401')).toBe('198.51.100.1');
  });

  it('masks other IPv6 to its /56', () => {
    expect(key('2001:db8:1:2::5')).toBe('2001:db8:1:0:0:0:0:0/56');
    expect(key('2001:db8:1:ff:aaaa:bbbb:cccc:dddd')).toBe('2001:db8:1:0:0:0:0:0/56');
    expect(key('2001:db8:1:100::1')).toBe('2001:db8:1:100:0:0:0:0/56');
    expect(key('2001:db8:2:2::5')).not.toBe(key('2001:db8:1:2::5'));
  });

  it('puts anything that is not an IP address in one bucket', () => {
    const bucket = key('garbage');
    expect(key(undefined)).toBe(bucket);
    expect(key('')).toBe(bucket);
    expect(key('1')).toBe(bucket);
    expect(key('198.51.100.1:443')).toBe(bucket);
    expect(key('198.51.100.1')).not.toBe(bucket);
  });

  // net.isIP accepts these IPv6 forms with an embedded IPv4 tail, but ipaddr.js 1.9.1 can't parse
  // them. Real proxies never write them; when one shows up it must not throw (a 500 per request).
  it('puts IPv6 forms the parser rejects in the same bucket instead of throwing', () => {
    const bucket = key('garbage');
    for (const ip of ['::1.2.3.4', '2001:db8::1.2.3.4', '64:ff9b::1.2.3.4', '::0.0.0.0']) {
      expect(key(ip)).toBe(bucket);
    }
  });
});
