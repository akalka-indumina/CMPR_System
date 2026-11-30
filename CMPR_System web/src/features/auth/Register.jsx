import { useEffect, useState } from 'react';
import { h } from '../../lib/h';
import { Fld, Sel } from '../../components/ui/Primitives';
import { PasswordStrength } from '../../components/ui/PasswordStrength';
import { B1, B2, INP } from '../../lib/constants';
import { encodeRegistrationDocuments } from '../../lib/appData';
import * as api from '../../lib/api';
import { checkPassword } from '../../lib/stationAccounts';
import {
  CITIZEN_GENDERS,
  normalizeIdentityNumber,
  SRI_LANKA_DISTRICTS,
} from '../../lib/registration';

const NIC_PATTERN = /^(?:\d{9}[VX]|\d{12})$/;
const DRIVING_LICENCE_PATTERN = /^(?=.*\d)[A-Z0-9]{5,20}$/;
const IMAGE_SIZE_LIMIT = 5 * 1024 * 1024;
const IMAGE_MIME_TYPES = ['image/jpeg', 'image/png'];

const EMPTY_FORM = {
  fullName: '',
  identityNumber: '',
  dateOfBirth: '',
  gender: '',
  email: '',
  mobile: '',
  address: '',
  district: '',
  documentType: 'NIC',
  password: '',
  confirmPassword: '',
};

export function Register({ go, toast, reapplyRef = '', reapplyPrefill = null, reapplyReason = '', onSubmitted }) {
  const [form, setForm] = useState(EMPTY_FORM);
  const [previousRejection, setPreviousRejection] = useState(reapplyReason || '');
  const [errors, setErrors] = useState({});
  const [images, setImages] = useState({});
  const [previews, setPreviews] = useState({});
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const imageSlots = form.documentType === 'NIC'
    ? [['front', 'NIC Front Side Image'], ['back', 'NIC Back Side Image']]
    : [['licence', 'Driving Licence Image']];

  useEffect(() => {
    if (!reapplyRef) return;
    if (reapplyReason) setPreviousRejection(reapplyReason);
    if (reapplyPrefill) {
      setForm(current => ({
        ...current,
        fullName: reapplyPrefill.fullName || '',
        dateOfBirth: reapplyPrefill.dateOfBirth || '',
        gender: reapplyPrefill.gender || '',
        district: reapplyPrefill.district || '',
        documentType: reapplyPrefill.documentType || 'NIC',
      }));
    }
  }, [reapplyRef, reapplyPrefill, reapplyReason]);

  useEffect(() => {
    const urls = Object.fromEntries(Object.entries(images).map(([slot, file]) => [slot, URL.createObjectURL(file)]));
    setPreviews(urls);
    return () => Object.values(urls).forEach(url => URL.revokeObjectURL(url));
  }, [images]);

  const setField = key => event => {
    setForm(current => ({ ...current, [key]: event.target.value }));
    setErrors(current => ({ ...current, [key]: '' }));
  };

  const changeDocumentType = type => {
    setForm(current => ({ ...current, documentType: type, identityNumber: '' }));
    setImages({});
    setErrors({});
  };

  const selectImage = (slot, event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    const extension = file.name.split('.').pop()?.toLowerCase();
    const formatValid = ['jpg', 'jpeg', 'png'].includes(extension)
      && (!file.type || IMAGE_MIME_TYPES.includes(file.type.toLowerCase()));
    const key = `image_${slot}`;
    if (!formatValid || file.size > IMAGE_SIZE_LIMIT) {
      setImages(current => {
        const next = { ...current };
        delete next[slot];
        return next;
      });
      setErrors(current => ({
        ...current,
        [key]: !formatValid ? 'Choose a JPG, JPEG, or PNG image.' : 'Each image must be 5 MB or smaller.',
      }));
      return;
    }
    setImages(current => ({ ...current, [slot]: file }));
    setErrors(current => ({ ...current, [key]: '' }));
  };

  const removeImage = slot => {
    setImages(current => {
      const next = { ...current };
      delete next[slot];
      return next;
    });
    setErrors(current => ({ ...current, [`image_${slot}`]: '' }));
  };

  const submit = async () => {
    const nextErrors = {};
    const email = form.email.trim().toLowerCase();
    const identityNumber = normalizeIdentityNumber(form.identityNumber);
    const required = ['fullName', 'identityNumber', 'dateOfBirth', 'gender', 'email', 'mobile', 'address', 'district', 'password', 'confirmPassword'];
    required.forEach(key => {
      if (!form[key].trim()) nextErrors[key] = 'Required';
    });
    if (!CITIZEN_GENDERS.includes(form.gender)) nextErrors.gender = 'Select Male or Female.';
    if (!SRI_LANKA_DISTRICTS.includes(form.district)) nextErrors.district = 'Select a valid district.';
    if (form.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) nextErrors.email = 'Enter a valid email address.';
    if (form.identityNumber && form.documentType === 'NIC' && !NIC_PATTERN.test(identityNumber)) {
      nextErrors.identityNumber = 'Use 9 digits + V/X or 12 digits.';
    }
    if (form.identityNumber && form.documentType === 'Driving Licence' && !DRIVING_LICENCE_PATTERN.test(identityNumber)) {
      nextErrors.identityNumber = 'Use 5–20 letters and digits, with at least one digit. Spaces and hyphens are allowed.';
    }
    if (form.dateOfBirth && (
      Number.isNaN(new Date(`${form.dateOfBirth}T00:00:00`).getTime())
      || form.dateOfBirth > new Date().toISOString().slice(0, 10)
    )) nextErrors.dateOfBirth = 'Enter a valid date that is not in the future.';
    if (form.mobile && !/^\+?[\d\s()-]{7,20}$/.test(form.mobile.trim())) nextErrors.mobile = 'Enter a valid mobile number.';
    if (form.password && !checkPassword(form.password).strong) {
      nextErrors.password = 'Password must meet all strong password requirements below.';
    }
    if (form.password !== form.confirmPassword) nextErrors.confirmPassword = 'Passwords do not match.';
    imageSlots.forEach(([slot]) => {
      if (!images[slot]) nextErrors[`image_${slot}`] = 'This image is required.';
    });

    setErrors(nextErrors);
    if (Object.keys(nextErrors).length) {
      toast('Please correct the highlighted fields.', 'err');
      return;
    }

    setSubmitting(true);
    try {
      const documents = await encodeRegistrationDocuments(images);
      const result = await api.submitRegistration({
        fullName: form.fullName.trim(),
        identityNumber,
        dateOfBirth: form.dateOfBirth,
        gender: form.gender,
        email,
        mobile: form.mobile.trim(),
        address: form.address.trim(),
        district: form.district,
        documentType: form.documentType,
        password: form.password,
        previousReferenceNumber: reapplyRef || '',
        documents,
      });
      toast('Application submitted. Your identity verification is under review.');
      onSubmitted(result.application.referenceNumber, result.application.lookupToken || '');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not submit the application.', 'err');
    } finally {
      setSubmitting(false);
    }
  };

  return h`<div className="min-h-screen flex items-center justify-center p-4"><div className="w-full max-w-3xl bg-cd border border-bd rounded-xl p-6 space-y-4">
    <div><h1 className="font-bold text-lg">Citizen registration</h1><p className="text-mu text-xs mt-1">Provide your details exactly as they appear on your identity document. Your application will be reviewed by a police administrator.</p></div>
    ${previousRejection && h`<div className="rounded-lg border border-orange-500/40 bg-orange-500/10 p-3 text-sm"><b className="text-orange-400">Previous rejection:</b> ${previousRejection}</div>`}
    <div><h2 className="font-semibold text-sm mb-3">Personal Information</h2><div className="grid sm:grid-cols-2 gap-3">
      <${Fld} l="Full Name" err=${errors.fullName}><input className=${INP} value=${form.fullName} onChange=${setField('fullName')}/><//>
      <${Fld} l=${form.documentType === 'NIC' ? 'NIC Number' : 'Driving Licence Number'} err=${errors.identityNumber}><input className=${INP} autoComplete="off" value=${form.identityNumber} onChange=${setField('identityNumber')}/><//>
      <${Fld} l="Date of Birth" err=${errors.dateOfBirth}><input type="date" className=${INP} value=${form.dateOfBirth} onChange=${setField('dateOfBirth')}/><//>
      <${Fld} l="Gender" err=${errors.gender}><${Sel} v=${form.gender} set=${value => { setForm(current => ({ ...current, gender: value })); setErrors(current => ({ ...current, gender: '' })); }} opts=${CITIZEN_GENDERS} ph="Select Gender"/><//>
      <${Fld} l="Email Address" err=${errors.email}><input type="email" className=${INP} value=${form.email} onChange=${setField('email')}/><//>
      <${Fld} l="Mobile Number" err=${errors.mobile}><input type="tel" className=${INP} value=${form.mobile} onChange=${setField('mobile')}/><//>
      <div className="sm:col-span-2"><${Fld} l="Residential Address" err=${errors.address}><textarea rows="2" className=${INP} value=${form.address} onChange=${setField('address')}></textarea><//></div>
      <${Fld} l="District" err=${errors.district}><${Sel} v=${form.district} set=${value => { setForm(current => ({ ...current, district: value })); setErrors(current => ({ ...current, district: '' })); }} opts=${SRI_LANKA_DISTRICTS} ph="Select District"/><//>
    </div></div>
    <div><h2 className="font-semibold text-sm mb-3">Identity Document Information</h2><div className="grid sm:grid-cols-2 gap-3">
      <${Fld} l="Document Type"><${Sel} v=${form.documentType} set=${changeDocumentType} opts=${['NIC', 'Driving Licence']}/><//>
      ${imageSlots.map(([slot, label]) => h`<div key=${slot} className="sm:col-span-2"><${Fld} l=${label} err=${errors['image_' + slot]}><input type="file" accept=".jpg,.jpeg,.png,image/jpeg,image/png" className=${INP} onChange=${event => selectImage(slot, event)}/><//>${images[slot] && h`<div className="mt-2 flex items-center gap-3"><img src=${previews[slot]} alt=${label + ' preview'} className="h-24 max-w-40 rounded border border-bd object-contain"/><span className="text-xs text-mu truncate">${images[slot].name}</span><button type="button" className=${B2} onClick=${() => removeImage(slot)}>Remove</button></div>`}</div>`)}
      <p className="sm:col-span-2 text-xs text-mu">JPG, JPEG, or PNG only; maximum 5 MB per image. Uploaded identity images are accessible only to authenticated Super Administrators and removed after review.</p>
    </div></div>
    <div><h2 className="font-semibold text-sm mb-3">Account Information</h2><div className="grid sm:grid-cols-2 gap-3">
      <${Fld} l="Password" err=${errors.password}><div className="relative"><input type=${showPassword ? 'text' : 'password'} autoComplete="new-password" className=${INP + ' pr-14'} value=${form.password} onChange=${setField('password')}/><button type="button" className="absolute right-2.5 top-2 text-xs text-mu hover:text-tx" onClick=${() => setShowPassword(v => !v)}>${showPassword ? 'Hide' : 'Show'}</button></div><//>
      <${Fld} l="Confirm Password" err=${errors.confirmPassword}><input type=${showPassword ? 'text' : 'password'} autoComplete="new-password" className=${INP} value=${form.confirmPassword} onChange=${setField('confirmPassword')}/><//>
      <${PasswordStrength} value=${form.password}/>
    </div></div>
    <div className="flex flex-wrap gap-2 justify-end"><button className=${B2} onClick=${() => go('login')}>Back to sign in</button><button className=${B1} disabled=${submitting} onClick=${submit}>${submitting ? 'Submitting...' : 'Submit for verification'}</button></div>
  </div></div>`;
}
