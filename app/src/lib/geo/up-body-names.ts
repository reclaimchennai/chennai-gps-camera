/**
 * Hindi names for Uttar Pradesh's urban bodies, where we can stand
 * behind them.
 *
 * The seventeen Nagar Nigams and Noida's authority are written out by
 * hand: each corporation styles itself "<city> नगर निगम" on its own
 * site and boards. The ~600 Nagar Palika Parishads and Nagar Panchayats
 * are NOT here. LGD carries no Hindi for them (22 of UP's 770 bodies
 * have a Devanagari name there), and OpenStreetMap's Hindi town names
 * were tried and found wrong too often to print on a complaint (Banda
 * came out "बंडा"). Those bodies keep the English name alone, the same
 * rule Tamil Nadu's unnamed municipalities follow.
 *
 * Keys are the English body names scripts/add-up-pack.mjs writes.
 */
const UP_BODIES_HI: Record<string, string> = {
  "Agra Nagar Nigam": "आगरा नगर निगम",
  "Aligarh Nagar Nigam": "अलीगढ़ नगर निगम",
  "Ayodhya Nagar Nigam": "अयोध्या नगर निगम",
  "Bareilly Nagar Nigam": "बरेली नगर निगम",
  "Firozabad Nagar Nigam": "फिरोजाबाद नगर निगम",
  "Ghaziabad Nagar Nigam": "गाजियाबाद नगर निगम",
  "Gorakhpur Nagar Nigam": "गोरखपुर नगर निगम",
  "Jhansi Nagar Nigam": "झांसी नगर निगम",
  "Kanpur Nagar Nigam": "कानपुर नगर निगम",
  "Lucknow Nagar Nigam": "लखनऊ नगर निगम",
  "Mathura-Vrindavan Nagar Nigam": "मथुरा-वृंदावन नगर निगम",
  "Meerut Nagar Nigam": "मेरठ नगर निगम",
  "Moradabad Nagar Nigam": "मुरादाबाद नगर निगम",
  "Prayagraj Nagar Nigam": "प्रयागराज नगर निगम",
  "Saharanpur Nagar Nigam": "सहारनपुर नगर निगम",
  "Shahjahanpur Nagar Nigam": "शाहजहांपुर नगर निगम",
  "Varanasi Nagar Nigam": "वाराणसी नगर निगम",
  "Noida Authority": "नोएडा प्राधिकरण",
};

/** The Hindi name of a UP body, or null when we hold none. */
export function hindiBodyName(english: string | undefined): string | null {
  return (english && UP_BODIES_HI[english]) || null;
}

/** True for a body named the way the Uttar Pradesh pack names them. */
export function isUpBody(english: string | undefined): boolean {
  return Boolean(english && (/ Nagar (Nigam|Palika Parishad|Panchayat)$/.test(english) || english === "Noida Authority"));
}
