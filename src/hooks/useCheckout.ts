import { useState } from 'react';
import { createCheckoutSession } from '@/lib/stripe';
import { useToast } from '@/hooks/use-toast';

interface UseCheckoutParams {
  serviceType: string;
  isAnnual?: boolean;
  customerEmail?: string;
}

export function useCheckout() {
  const [isLoading, setIsLoading] = useState(false);
  const { toast } = useToast();

  const initiateCheckout = async ({ serviceType, customerEmail }: UseCheckoutParams) => {
    if (serviceType === 'enterprise') {
      // Enterprise requires custom consultation
      window.location.href = '/contact?service=enterprise';
      return;
    }

    setIsLoading(true);

    try {
      const { url } = await createCheckoutSession({
        serviceType,
        returnPath: window.location.pathname,
        customerEmail,
      });

      // Redirect to Stripe Checkout
      window.location.href = url;
    } catch (error) {
      console.error('Checkout error:', error);
      toast({
        title: 'Checkout Error',
        description: 'We could not start the checkout process. Please try again in a moment.',
        variant: 'destructive',
      });
    } finally {
      setIsLoading(false);
    }
  };

  return {
    initiateCheckout,
    isLoading,
  };
}
