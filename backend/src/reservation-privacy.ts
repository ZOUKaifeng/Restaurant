// The version identifies the exact platform-owned text below. Change it with the text,
// never derive it from merchant input or silently rewrite existing reservation snapshots.
export const PLATFORM_RESERVATION_PRIVACY_VERSION = 'reservation-privacy-v1';
export const reservationPrivacyNotice = {
  title: 'Reservation privacy notice',
  sections: [
    { title: 'Information collected', text: 'Table Folk collects your name, email or phone number, party size, requested date and time, and any notes you submit with this reservation request. Please do not include sensitive personal information in the notes.' },
    { title: 'How information is used', text: 'Table Folk and the restaurant use these details to receive and manage your request, contact you about it, and provide reservation status and cancellation. Submitting a reservation request does not sign you up for a customer account or marketing messages.' },
    { title: 'Who handles the information', text: 'Your request is available to the restaurant operators authorized to manage reservations. Table Folk and the service providers needed to host the platform and deliver reservation messages process the information for those functions.' },
    { title: 'Managing your request', text: 'The reservation management link lets you view the request status and request cancellation. Keep that link private. Contact the restaurant through its listed contact details for corrections, questions about the request, or requests concerning your reservation information. Cancelling a request does not automatically delete the reservation record.' },
  ],
} as const;
