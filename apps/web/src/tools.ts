import type { noteRoutes, reminderRoutes } from '@omnibridge/contract';
import { ApiError } from '@omnibridge/core';
import type { Handlers } from './contract.ts';

const notFound = () => Promise.reject(new ApiError({ status: 404, code: 'not_found' }));

/** M14 Reminders and Notes (T-1401). The contract comes first; every call is off. */
export function toolHandlers(): Handlers<typeof reminderRoutes> & Handlers<typeof noteRoutes> {
  return {
    listReminders: notFound,
    listReminderAssignees: notFound,
    getReminder: notFound,
    createReminder: notFound,
    updateReminder: notFound,
    completeReminder: notFound,
    snoozeReminder: notFound,
    deleteReminder: notFound,
    listNotes: notFound,
    getNote: notFound,
    createNote: notFound,
    updateNote: notFound,
    deleteNote: notFound,
  };
}
