import { useEffect, useState } from 'react';

export default function AttachmentThumbnail({ file, savedUrl }: { file: File | null; savedUrl?: string }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!file) return;
    const objectUrl = URL.createObjectURL(file);
    setUrl(objectUrl);
    return () => { URL.revokeObjectURL(objectUrl); };
  }, [file]);
  return savedUrl || url ? <img className="agent-attachment-thumbnail" src={savedUrl ?? url!} alt="Attachment preview" /> : null;
}
