import React, { useId } from "react";

export const AppTreeIcon: React.FC<{ className?: string; style?: React.CSSProperties }> = ({
  className,
  style,
}) => {
  const uid = useId();
  const topId = `${uid}-top`;
  const leftId = `${uid}-left`;
  const rightId = `${uid}-right`;
  const trunkId = `${uid}-trunk`;

  return (
    <svg
      viewBox="0 0 64 64"
      className={className}
      style={style}
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={topId} x1="18" y1="6" x2="46" y2="40" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#4fd193" />
          <stop offset="52%" stopColor="#2ea069" />
          <stop offset="100%" stopColor="#217d4f" />
        </linearGradient>
        <linearGradient id={leftId} x1="8" y1="18" x2="32" y2="46" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#3ec285" />
          <stop offset="100%" stopColor="#207a4d" />
        </linearGradient>
        <linearGradient id={rightId} x1="34" y1="18" x2="56" y2="46" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#2a9460" />
          <stop offset="100%" stopColor="#19633e" />
        </linearGradient>
        <linearGradient id={trunkId} x1="25" y1="26" x2="39" y2="60" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#a8704c" />
          <stop offset="55%" stopColor="#8b5a3c" />
          <stop offset="100%" stopColor="#6e442b" />
        </linearGradient>
      </defs>
      <circle cx="19.5" cy="31.5" r="14.5" fill={`url(#${leftId})`} />
      <circle cx="44.5" cy="31.5" r="14.5" fill={`url(#${rightId})`} />
      <circle cx="32" cy="20.5" r="16.5" fill={`url(#${topId})`} />
      <circle cx="24" cy="29.5" r="12.5" fill="#2ea069" />
      <circle cx="40" cy="30" r="12.5" fill="#238253" />
      <circle cx="32" cy="23.5" r="13.5" fill={`url(#${topId})`} />
      <ellipse
        cx="25.5"
        cy="14.5"
        rx="7.5"
        ry="4.6"
        transform="rotate(-26 25.5 14.5)"
        fill="#7be8b3"
        opacity="0.42"
      />
      <path
        d="M27.6 58.6C28.4 53.5 28.8 46.8 28.9 40.6L21.4 33.1C20.5 32.2 20.6 30.8 21.5 30C22.3 29.2 23.6 29.3 24.4 30.1L29.6 34.9V26.4C29.6 25.1 30.7 24 32 24C33.3 24 34.4 25.1 34.4 26.4V34.9L39.6 30.1C40.4 29.3 41.7 29.2 42.5 30C43.4 30.8 43.5 32.2 42.6 33.1L35.1 40.6C35.2 46.8 35.6 53.5 36.4 58.6C36.6 59.8 35.2 60.5 32 60.5C28.8 60.5 27.4 59.8 27.6 58.6Z"
        fill={`url(#${trunkId})`}
      />
    </svg>
  );
};

export const SnowflakeIcon: React.FC = () => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.4"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <line x1="12" y1="2" x2="12" y2="22" />
    <line x1="2" y1="12" x2="22" y2="12" />
    <line x1="4.93" y1="4.93" x2="19.07" y2="19.07" />
    <line x1="19.07" y1="4.93" x2="4.93" y2="19.07" />
    <polyline points="9 5 12 8 15 5" />
    <polyline points="9 19 12 16 15 19" />
    <polyline points="5 9 8 12 5 15" />
    <polyline points="19 9 16 12 19 15" />
  </svg>
);

export const SunIcon: React.FC = () => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <circle cx="12" cy="12" r="4.2" fill="currentColor" fillOpacity="0.22" />
    <line x1="12" y1="1.9" x2="12" y2="4.2" />
    <line x1="12" y1="19.8" x2="12" y2="22.1" />
    <line x1="1.9" y1="12" x2="4.2" y2="12" />
    <line x1="19.8" y1="12" x2="22.1" y2="12" />
    <line x1="4.86" y1="4.86" x2="6.48" y2="6.48" />
    <line x1="17.52" y1="17.52" x2="19.14" y2="19.14" />
    <line x1="19.14" y1="4.86" x2="17.52" y2="6.48" />
    <line x1="6.48" y1="17.52" x2="4.86" y2="19.14" />
  </svg>
);

export const PeriodicIcon: React.FC = () => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.3"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <polyline points="17 2 21 6 17 10" />
    <path d="M3 11V9a4 4 0 0 1 4-4h14" />
    <polyline points="7 22 3 18 7 14" />
    <path d="M21 13v2a4 4 0 0 1-4 4H3" />
  </svg>
);

export const ReadyIcon: React.FC = () => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.6"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <circle cx="12" cy="12" r="8.5" />
  </svg>
);

export const InProgressIcon: React.FC = () => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.4"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <circle cx="12" cy="12" r="8.5" />
    <path d="M12 3.5a8.5 8.5 0 0 1 0 17Z" fill="currentColor" stroke="none" />
  </svg>
);

export const ReviewNeededIcon: React.FC = () => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.3"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M2.5 12s3.8-6.5 9.5-6.5S21.5 12 21.5 12s-3.8 6.5-9.5 6.5S2.5 12 2.5 12Z" />
    <circle cx="12" cy="12" r="2.7" fill="currentColor" stroke="none" />
  </svg>
);

export const QaNeededIcon: React.FC = () => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.2"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M9 3h6" />
    <path d="M10 3v5.4l-5.1 8.8A2.3 2.3 0 0 0 6.9 20.5h10.2a2.3 2.3 0 0 0 2-3.3L14 8.4V3" />
    <path d="M7.6 14.5h8.8" />
  </svg>
);

export const DoneIcon: React.FC = () => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.6"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <polyline points="5 12.5 10 17.5 19.5 7" />
  </svg>
);

export const BlockedIcon: React.FC = () => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.5"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <circle cx="12" cy="12" r="9" />
    <line x1="5.6" y1="5.6" x2="18.4" y2="18.4" />
  </svg>
);

export const RejectIcon: React.FC = () => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.6"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <line x1="6" y1="6" x2="18" y2="18" />
    <line x1="18" y1="6" x2="6" y2="18" />
  </svg>
);

export const UserIcon: React.FC = () => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.2"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <circle cx="12" cy="8" r="4" />
    <path d="M4 20c0-3.6 3.6-6 8-6s8 2.4 8 6" />
  </svg>
);

export const ChatNoteIcon: React.FC = () => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.1"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M21 12a8 8 0 0 1-8 8H6l-3 2 1-4a8 8 0 1 1 17-6Z" />
  </svg>
);

export const LinkNoteIcon: React.FC = () => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.1"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M10 13a5 5 0 0 0 7.07 0l2.83-2.83a5 5 0 0 0-7.07-7.07L11 4.93" />
    <path d="M14 11a5 5 0 0 0-7.07 0L4.1 13.83a5 5 0 0 0 7.07 7.07L13 19.07" />
  </svg>
);

export const DocNoteIcon: React.FC = () => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.1"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z" />
    <polyline points="14 3 14 8 19 8" />
    <line x1="9" y1="13" x2="15" y2="13" />
    <line x1="9" y1="17" x2="13" y2="17" />
  </svg>
);

export const ReviewDocIcon: React.FC = () => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.1"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z" />
    <polyline points="14 3 14 8 19 8" />
    <polyline points="9 15 11.2 17.2 15.5 12.8" />
  </svg>
);

export const CheckCircleIcon: React.FC = () => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.4"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <circle cx="12" cy="12" r="9" />
    <polyline points="8.5 12.5 11 15 15.8 9.6" />
  </svg>
);

export const ExternalLinkIcon: React.FC = () => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.2"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M14 4h6v6" />
    <path d="M10 14 20 4" />
    <path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" />
  </svg>
);

export const CheckMarkIcon: React.FC = () => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.8"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <polyline points="5.5 12.5 10 17 18.5 7.5" />
  </svg>
);

export const SpinnerIcon: React.FC = () => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.6"
    strokeLinecap="round"
  >
    <circle cx="12" cy="12" r="8.5" strokeOpacity="0.22" />
    <path d="M12 3.5a8.5 8.5 0 0 1 8.5 8.5" />
  </svg>
);

export const WaitingQuestionIcon: React.FC = () => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.5"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M9.2 9.2a3.1 3.1 0 0 1 5.9 1c0 2-3 2.5-3 4.3" />
    <circle cx="12" cy="18" r="1.1" fill="currentColor" stroke="none" />
  </svg>
);

export const UnreadBellIcon: React.FC = () => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.3"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M18 15H6c1.1-1.1 1.7-2.4 1.7-4.4a4.3 4.3 0 0 1 8.6 0c0 2 .6 3.3 1.7 4.4Z" />
    <path d="M10.2 18.5a2 2 0 0 0 3.6 0" />
  </svg>
);

export const SettingsIcon: React.FC = () => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.1"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <circle cx="12" cy="12" r="3" />
    <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
  </svg>
);

export const ErrorAlertIcon: React.FC = () => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.6"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <line x1="12" y1="6.5" x2="12" y2="13.5" />
    <circle cx="12" cy="17.5" r="1.2" fill="currentColor" stroke="none" />
  </svg>
);

export const ArchiveBoxIcon: React.FC = () => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <rect x="2.5" y="4" width="19" height="4.5" rx="1.2" />
    <path d="M4.5 8.5v10a1.5 1.5 0 0 0 1.5 1.5h12a1.5 1.5 0 0 0 1.5-1.5v-10" />
    <line x1="9.5" y1="13" x2="14.5" y2="13" />
  </svg>
);

export const SparklesIcon: React.FC = () => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z" />
    <path d="M19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9L19 15z" />
  </svg>
);

export const ProjectIcon: React.FC = () => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M3 7.5A2 2 0 0 1 5 5.5h4.2l2 2H19a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-10Z" />
  </svg>
);

export const PropertiesIcon: React.FC = () => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.1"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <line x1="3" y1="6" x2="7" y2="6" />
    <circle cx="9.5" cy="6" r="2.2" />
    <line x1="12" y1="6" x2="21" y2="6" />
    <line x1="3" y1="12" x2="12" y2="12" />
    <circle cx="14.5" cy="12" r="2.2" />
    <line x1="17" y1="12" x2="21" y2="12" />
    <line x1="3" y1="18" x2="8" y2="18" />
    <circle cx="10.5" cy="18" r="2.2" />
    <line x1="13" y1="18" x2="21" y2="18" />
  </svg>
);

export const CopyIcon: React.FC = () => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.1"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <rect x="9" y="9" width="11" height="11" rx="2" />
    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
  </svg>
);

export const PasteIcon: React.FC = () => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.1"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" />
    <rect x="8" y="2" width="8" height="4" rx="1" />
  </svg>
);

export const KanbanAddIcon: React.FC = () => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.1"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <rect x="3" y="3.5" width="5.5" height="16" rx="1.2" fill="currentColor" fillOpacity="0.14" />
    <rect x="11.5" y="3.5" width="5.5" height="9.5" rx="1.2" />
    <line x1="17.5" y1="14.5" x2="17.5" y2="21.5" />
    <line x1="14" y1="18" x2="21" y2="18" />
  </svg>
);

export const CollapseColumnIcon: React.FC = () => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <line x1="5" y1="5" x2="5" y2="19" />
    <polyline points="14.5 7 9.5 12 14.5 17" />
    <line x1="9.5" y1="12" x2="20" y2="12" />
  </svg>
);

export const ExpandColumnIcon: React.FC = () => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <line x1="5" y1="5" x2="5" y2="19" />
    <polyline points="14.5 7 19.5 12 14.5 17" />
    <line x1="9" y1="12" x2="19.5" y2="12" />
  </svg>
);

export const TomatoIcon: React.FC<{ className?: string; style?: React.CSSProperties }> = ({
  className,
  style,
}) => (
  <svg
    viewBox="0 0 24 24"
    className={className}
    style={style}
    aria-hidden="true"
  >
    <circle cx="12" cy="13.5" r="8.5" fill="#e03131" />
    <ellipse cx="9.2" cy="10.8" rx="2.6" ry="1.6" transform="rotate(-24 9.2 10.8)" fill="#ff7a7a" opacity="0.58" />
    <path
      d="M12 6.8C10.5 4.9 8.2 4.7 6.8 5.9c1.5.2 2.6.9 3.4 2.1-1.4-.2-2.7.2-3.7 1.1 1.7.1 3.3-.2 4.6-1.1.2 1 .6 1.8 1.2 2.4.5-.7.9-1.5 1-2.4 1.3.9 2.9 1.2 4.6 1.1-1-.9-2.3-1.3-3.7-1.1.8-1.2 1.9-1.9 3.4-2.1-1.4-1.2-3.7-1-5.6.9Z"
      fill="#2b8a3e"
    />
    <path d="M12 2.8v4" stroke="#237032" strokeWidth="1.9" strokeLinecap="round" />
  </svg>
);
