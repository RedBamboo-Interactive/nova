// These runners open, write and archive real discussions, so they never pick a host by themselves
// and refuse the live Leaf unless LEAF_TEST_LIVE=1 says it is meant.
module.exports = function testHost() {
  const url = process.env.REDLEAF_BASE_URL
  if (!url) throw new Error('Set REDLEAF_BASE_URL to the Leaf this browser test should use.')
  const { hostname, port } = new URL(url)
  const mayBeLive = ['18800', '18804'].includes(port) || !['127.0.0.1', 'localhost', '[::1]'].includes(hostname)
  if (mayBeLive && process.env.LEAF_TEST_LIVE !== '1') {
    throw new Error(`${url} is the live Leaf or not on this machine: use a test host, or set LEAF_TEST_LIVE=1 when this check needs the live one.`)
  }
  return url
}