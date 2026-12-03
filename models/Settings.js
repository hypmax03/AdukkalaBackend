import mongoose from 'mongoose';

const settingsSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true, default: 'site_config' },
    restaurantName: { type: String, default: 'ADUKKALA' },
    malayalamName: { type: String, default: 'അടുക്കള' },
    tagline: { type: String, default: 'The Heart of Kerala Flavours.' },
    malayalamTagline: { type: String, default: 'നാടിന്റെ രുചി, സ്നേഹത്തോടെ.' },
    heroHeadline: { type: String, default: 'Discover the Authentic Taste of Kerala.' },
    heroSubheadline: {
      type: String,
      default:
        'From the aromatic kitchens of Malabar to the traditional flavours of Kerala, അടുക്കള brings you authentic food, prepared with love and served with tradition.'
    },
    brandColor: { type: String, default: '#596B45' },
    phone: { type: String, default: 'Configure phone in Admin Settings' },
    whatsapp: { type: String, default: 'Configure WhatsApp in Admin Settings' },
    email: { type: String, default: 'Configure email in Admin Settings' },
    address: { type: String, default: 'Configure restaurant street address in Admin Settings / Site Studio' },
    deliveryAreas: { type: String, default: 'Dine-In Table Service' },
    openingHours: { type: String, default: 'Configure daily opening hours in Admin Settings' },
    websiteUrl: { type: String, default: '' },
    priceRange: { type: String, default: '₹₹' },
    isPublished: { type: Boolean, default: true },
    lastPublishedAt: { type: String, default: 'Live' }
  },
  { timestamps: true }
);

export const Settings = mongoose.model('Settings', settingsSchema);
