import { safeHttpUrl } from '../../utils/safe-url';

interface ExternalLinkProps {
  url: string;
  className?: string;
}

/**
 * Applicant-supplied URL. Rendered as an anchor only when it is http(s) (defence in depth
 * against javascript:/data: even though the API validates); otherwise as inert text.
 */
export function ExternalLink({ url, className }: ExternalLinkProps) {
  const href = safeHttpUrl(url);
  if (!href) return <span className={className}>{url}</span>;
  return (
    <a href={href} target="_blank" rel="noopener noreferrer nofollow" className={className}>
      {url}
    </a>
  );
}
