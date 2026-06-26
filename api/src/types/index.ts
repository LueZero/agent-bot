export interface ApiUser {
  id: string;
  name: string;
  createdAt: string;
  lastUsed?: string;
}

export interface PasskeyCredential {
  id: string;
  credentialId: string;
  publicKey: string;
  counter: number;
  userId: string;
  createdAt: string;
  lastUsed?: string;
}
