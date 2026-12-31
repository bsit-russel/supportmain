/** How an unread ticket's number looks: bold in the theme's highlight colour. */
export const UNREAD_NUMBER = 'font-bold text-teal-700 dark:text-teal-400';

/** Says for screen readers what the bold shows everyone else. */
export const UnreadNote = () => <span className="sr-only"> (unread)</span>;
