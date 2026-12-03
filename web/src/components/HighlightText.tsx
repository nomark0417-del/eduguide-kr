import React from 'react';
import {
  buildFlexibleKoreanRegexPattern,
  expandTokenAliases,
  normalizeKoreanSearchText,
  tokenizeQuery,
} from '../utils/koreanText';

interface HighlightTextProps {
  text: string;
  query: string;
  className?: string;
}

export const HighlightText: React.FC<HighlightTextProps> = ({
  text,
  query,
  className,
}) => {
  const baseTokens = tokenizeQuery(query);
  if (baseTokens.length === 0 || !text) {
    return <span className={className}>{text}</span>;
  }

  const tokens = Array.from(
    new Set(
      baseTokens
        .flatMap((token) => expandTokenAliases(token))
        .filter((term) => term.length >= 2)
    )
  );

  const pattern = tokens
    .slice()
    .sort((a, b) => b.length - a.length)
    .map(buildFlexibleKoreanRegexPattern)
    .join('|');

  if (!pattern) {
    return <span className={className}>{text}</span>;
  }

  const regex = new RegExp(`(${pattern})`, 'gi');
  const parts = text.split(regex);

  return (
    <span className={className}>
      {parts.map((part, index) => {
        const partLower = part.toLowerCase();
        const partNorm = normalizeKoreanSearchText(partLower);
        const isMatch = tokens.some((token) => {
          const tokenNorm = normalizeKoreanSearchText(token);
          return (
            token.toLowerCase() === partLower ||
            (tokenNorm.length >= 2 && partNorm === tokenNorm)
          );
        });
        return isMatch ? (
          <mark key={index} className="search-highlight">
            {part}
          </mark>
        ) : (
          <React.Fragment key={index}>{part}</React.Fragment>
        );
      })}
    </span>
  );
};
