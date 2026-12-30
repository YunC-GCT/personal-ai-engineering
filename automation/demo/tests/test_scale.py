import unittest
from scale import scale

class ExistingScale(unittest.TestCase):
    def test_positive(self):
        self.assertEqual(scale(3, 2), 6)
    def test_negative(self):
        self.assertEqual(scale(-2, 3), -6)
