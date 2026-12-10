export default ({ Type, getAttachments, getAttachmentDownloadUrl }) => ({
  name: 'verify_attachment',
  label: 'Verify attachment',
  description: 'Ask the isolated HTTP fixture to download a selected attachment.',
  parameters: Type.Object({ filename: Type.String() }),
  async execute(_id, { filename }, signal) {
    const matches = getAttachments().filter(file => file.originalName === filename);
    if (matches.length !== 1) throw new Error('Attachment must be selected exactly once.');
    const [{ fileId }] = matches;
    const url = await getAttachmentDownloadUrl(fileId, signal);
    const response = await fetch(new URL('/verify-attachment', process.env.AUDIT_ATTACHMENT_PEER_URL), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
      signal,
      redirect: 'error',
    });
    if (!response.ok) throw new Error(`Attachment fixture returned HTTP ${response.status}.`);
    const receipt = await response.json();
    return { content: [{ type: 'text', text: JSON.stringify(receipt) }], details: {} };
  },
});
